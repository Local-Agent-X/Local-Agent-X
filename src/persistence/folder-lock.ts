/**
 * The one cross-process lock: a folder holding its owner's token. Every file or
 * record two processes share is read, changed and written back under one
 * (durable-jsonl.ts, ops/op-store.ts, protocols/learned-effectiveness.ts); how
 * long to wait, and what to do when the wait runs out, is the caller's.
 *
 * What keeps two holders apart:
 *  - The folder appears already holding its token: it is built under a private
 *    name and renamed into place. Made in place (mkdir, then the token) it stood
 *    empty for a moment, a reclaimer's rmdir could delete it, and the owner then
 *    wrote its token into the next taker's folder (Windows CI, 2026-11-15).
 *  - Nothing is removed by the lock's path alone. A release removes its own
 *    token, a reclaimer the tokens it judged, and the folder goes by rmdir,
 *    which refuses one that holds anybody else's.
 *  - A holder known to be running is never overtaken, however long it takes. Age
 *    decides only about an owner nobody can judge.
 */
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, utimesSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { currentProcessIncarnation, lockOwnersGone, processAlive, processIncarnationMatches } from "./process-incarnation.js";

/** Past this a lock's owner is looked at more closely (its start time read, a
 *  process spawn on Windows); before it, only a pid that is gone counts. */
const STALE_MS = 2_000;
/** Past this a lock is abandoned when its owner cannot be judged: a record that
 *  will not open, a pid without a start time to tell it from a later process that
 *  reused it, a start time that cannot be read. */
const ABANDONED_MS = 60_000;
/** An empty folder holds no claim: it is a release whose rmdir failed. The grace
 *  leaves a release under way time to finish. */
const EMPTY_GRACE_MS = 250;
/** How many times a removal Windows refused for a moment is retried. */
const REMOVAL_RETRIES = 20;
const RETRY_MS = 10;
const WAIT_RETRY_MAX_MS = 60;
/** How often a waiter looks at whether the holder is gone; the first look is at once. */
const JUDGE_EVERY_MS = 100;
/** How often one lock's leftover staging folders are looked for: it lists the parent folder. */
const SWEEP_EVERY_MS = 60_000;
/** How soon a release Windows kept refusing is tried again. */
const UNRELEASED_RETRY_MS = 1_000;

/** What Windows answers for a moment while a scanner or indexer has a folder
 *  open, or while a folder of that name is still being deleted. */
const TRANSIENT_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const LOCK_HELD_CODES = new Set(["EEXIST", "ENOTEMPTY", ...TRANSIENT_CODES]);

const sleeper = new Int32Array(new SharedArrayBuffer(4));
/** The locks this call stack already holds: taking one again runs under it. */
const held = new Set<string>();
/** Tokens this process is done with but could not delete, and the lock each is in.
 *  They name a live process, so nobody else may take those locks over. */
const unreleased = new Map<string, string>();
const sweptAt = new Map<string, number>();

export type FolderLockPoint = "before_publish" | "after_acquire" | "after_reclaim_observe";
let lockHook: ((point: FolderLockPoint, lock: string) => void) | null = null;

export function _setFolderLockHookForTests(hook: ((point: FolderLockPoint, lock: string) => void) | null): void {
  lockHook = hook;
}

/**
 * Take the exclusive lock folder `lock` and return its release, or null when it
 * could not be had within `waitMs`. Throws when it cannot be made at all (its
 * parent folder is missing). Blocks, and is reentrant for as long as it is held,
 * so release it before returning to the event loop.
 */
export function acquireFolderLock(lock: string, waitMs: number): (() => void) | null {
  if (held.has(lock)) return () => { /* the outer holder releases it */ };
  const claim = new StagedClaim(lock);
  const deadline = Date.now() + waitMs;
  let judgeAt = 0;
  try {
    for (let tries = 0; !claim.publish(); tries++) {
      if (tries === 0) {
        finishReleases(lock);
        sweepStaging(lock, claim.token);
      }
      if (Date.now() >= judgeAt) {
        if (reclaimDeadLock(lock)) continue;
        judgeAt = Date.now() + JUDGE_EVERY_MS;
      }
      const left = deadline - Date.now();
      if (left <= 0) return null;
      pause(Math.min(waitDelay(tries), left));
    }
  } finally { claim.discard(); }
  held.add(lock);
  lockHook?.("after_acquire", lock);
  return () => {
    held.delete(lock);
    releaseOwned(lock, claim.token);
  };
}

/** A lock folder built aside. Kept across tries, so a waiter pays for building
 *  it once and each further try is one rename. */
class StagedClaim {
  readonly token = randomUUID();
  // Read before the wait starts: a process's first incarnation read can take a second.
  private readonly owner = JSON.stringify({ pid: process.pid, incarnation: currentProcessIncarnation() });
  private readonly path: string;
  private made = false;
  private staged = false;
  private stagedAt = 0;

  constructor(private readonly lock: string) { this.path = `${lock}.${this.token}`; }

  /** Rename the claim into place; false while something is already there. */
  publish(): boolean {
    // The rename alone does not refuse everything: it replaces an empty folder
    // on POSIX and a plain file on Windows.
    if (existsSync(this.lock)) return false;
    try {
      this.stage();
      lockHook?.("before_publish", this.lock);
      renameSync(this.path, this.lock);
      this.made = false;
      return true;
    } catch (error) {
      if (errorCode(error) === "ENOENT" && this.staged && !existsSync(this.path)) {
        // Swept as abandoned: build it again. A missing parent folder throws there.
        this.made = this.staged = false;
        return false;
      }
      if (!existsSync(this.lock) && !LOCK_HELD_CODES.has(errorCode(error))) throw error;
      return false;
    }
  }

  private stage(): void {
    if (this.staged) {
      // The folder's time is the lock's age, which starts when it is taken.
      if (Date.now() - this.stagedAt < STALE_MS / 2) return;
      const now = new Date();
      utimesSync(this.path, now, now);
      this.stagedAt = now.getTime();
      return;
    }
    if (!this.made) mkdirSync(this.path, { mode: 0o700 });
    this.made = true;
    // Staged only once the token is in: a refused write is tried again, never
    // renamed into place as a lock with no owner.
    writeFileSync(join(this.path, this.token), this.owner, { mode: 0o600 });
    this.staged = true;
    this.stagedAt = Date.now();
  }

  discard(): void {
    if (this.made) retryRemoval(() => rmSync(this.path, { recursive: true, force: true }), isTransient);
  }
}

function releaseOwned(lock: string, token: string): void {
  if (retryRemoval(() => removeClaim(lock, token), (error) => releaseMayPass(error, lock, token))) return;
  unreleased.set(token, lock);
  retryReleasesLater();
}

function removeClaim(lock: string, token: string): void {
  rmSync(join(lock, token), { force: true });
  rmdirSync(lock);
}

function releaseMayPass(error: unknown, lock: string, token: string): boolean {
  return isTransient(error) || (errorCode(error) === "ENOTEMPTY" && !heldByAnother(lock, token));
}

/** Try once more to delete what earlier releases left, in `only` or anywhere. */
function finishReleases(only?: string): void {
  for (const [token, lock] of unreleased) {
    if (only !== undefined && lock !== only) continue;
    try { removeClaim(lock, token); } catch (error) {
      if (releaseMayPass(error, lock, token)) continue;
    }
    unreleased.delete(token);
  }
}

let releaseTimer: NodeJS.Timeout | null = null;
function retryReleasesLater(): void {
  if (releaseTimer) return;
  releaseTimer = setTimeout(() => {
    releaseTimer = null;
    finishReleases();
    if (unreleased.size > 0) retryReleasesLater();
  }, UNRELEASED_RETRY_MS);
  releaseTimer.unref();
}

/** Whether the folder holds a claim that is not `token`. Windows can list a
 *  deleted token until the last reader of it closes. */
function heldByAnother(lock: string, token: string): boolean {
  try { return readdirSync(lock).some((name) => name !== token); } catch { return false; }
}

/** Remove a lock nobody holds. True only when this call removed it. */
function reclaimDeadLock(lock: string): boolean {
  // The names are read before the age: were the lock replaced in between, the
  // old one's age would condemn the new owner's token.
  let names: string[] | null = null;
  try { names = readdirSync(lock); } catch { /* gone, a file, or unreadable: the stat tells */ }
  const now = Date.now();
  let stat;
  try { stat = lstatSync(lock); } catch { return false; }
  // A link is nobody's lock, and what is behind it is not ours to delete.
  if (stat.isSymbolicLink()) return false;
  const age = now - stat.mtimeMs;
  if (!stat.isDirectory()) {
    // An old build's lock was a file.
    if (age <= STALE_MS) return false;
    try { rmSync(lock, { force: true }); return true; } catch { return false; }
  }
  if (!names || !isAbandoned(lock, names, age)) return false;
  lockHook?.("after_reclaim_observe", lock);
  try {
    for (const name of names) rmSync(join(lock, name), { recursive: true, force: true });
    rmdirSync(lock);
    return true;
  } catch { return false; }
}

function isAbandoned(lock: string, names: readonly string[], age: number): boolean {
  if (names.length === 0) return age > EMPTY_GRACE_MS;
  // A fresh lock is a writer at work, unless every owner it names is gone.
  if (age <= STALE_MS) return lockOwnersGone(lock, names);
  const owners = names.map((name) => ownerState(join(lock, name)));
  if (owners.includes("alive")) return false;
  return age > ABANDONED_MS || !owners.includes("unknown");
}

/** Whether the owner a token names still runs: "alive" and "gone" are known,
 *  "unknown" is not dead, and only age settles it. */
function ownerState(tokenPath: string): "alive" | "gone" | "unknown" {
  let text: string;
  try { text = readFileSync(tokenPath, "utf-8"); } catch { return "unknown"; }
  let owner: { pid?: unknown; incarnation?: unknown } | null;
  // A lock appears with its record complete, so a malformed one is nobody's.
  try { owner = JSON.parse(text) as typeof owner; } catch { return "gone"; }
  if (typeof owner?.pid !== "number") return "gone";
  if (typeof owner.incarnation !== "string") return processAlive(owner.pid) ? "unknown" : "gone";
  const same = processIncarnationMatches(owner.pid, owner.incarnation);
  if (same === null) return "unknown";
  return same ? "alive" : "gone";
}

const STAGED_SUFFIX = /^\.[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}(\.swept)?$/;

/** Remove the staging folders of waiters that were killed. Only a caller that had
 *  to wait looks, and once a minute per lock. */
function sweepStaging(lock: string, ownToken: string): void {
  const now = Date.now();
  if (now - (sweptAt.get(lock) ?? 0) < SWEEP_EVERY_MS) return;
  if (sweptAt.size >= 1_000) sweptAt.clear();
  sweptAt.set(lock, now);
  const parent = dirname(lock);
  const prefix = basename(lock);
  let names: string[];
  try { names = readdirSync(parent); } catch { return; }
  for (const name of names) {
    const suffix = name.startsWith(prefix) ? name.slice(prefix.length) : "";
    if (!STAGED_SUFFIX.test(suffix) || suffix === `.${ownToken}`) continue;
    const path = join(parent, name);
    try {
      if (!stagingIsLeftover(path, now)) continue;
      // Moved aside whole first: were its owner running after all, deleting the
      // token in place could let it publish a lock with no token in it.
      const aside = suffix.endsWith(".swept") ? path : `${path}.swept`;
      if (aside !== path) renameSync(path, aside);
      rmSync(aside, { recursive: true, force: true });
    } catch { /* published, swept by another, or refused for now */ }
  }
}

function stagingIsLeftover(path: string, now: number): boolean {
  const stat = lstatSync(path);
  if (!stat.isDirectory()) return false;
  if (path.endsWith(".swept")) return true;
  const tokens = readdirSync(path);
  // Most are live waiters, and a waiter keeps its folder's time fresh: a start
  // time is read only for one that stopped doing so.
  if (now - stat.mtimeMs <= ABANDONED_MS) return lockOwnersGone(path, tokens);
  return !tokens.some((token) => ownerState(join(path, token)) === "alive");
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? "";
}

function isTransient(error: unknown): boolean {
  return TRANSIENT_CODES.has(errorCode(error));
}

/** False when the removal was still refused after every retry. */
function retryRemoval(remove: () => void, mayPass: (error: unknown) => boolean): boolean {
  for (let attempt = 0; ; attempt++) {
    try { remove(); return true; } catch (error) {
      if (!mayPass(error)) return true;
      if (attempt >= REMOVAL_RETRIES) return false;
      pause(RETRY_MS);
    }
  }
}

/** Doubles from RETRY_MS to WAIT_RETRY_MAX_MS, spread so waiters do not all come
 *  back for the same release: a rename that loses costs the winner time too. */
function waitDelay(tries: number): number {
  const base = Math.min(RETRY_MS * 2 ** tries, WAIT_RETRY_MAX_MS);
  return base / 2 + Math.random() * base;
}

function pause(ms: number): void {
  Atomics.wait(sleeper, 0, 0, ms);
}
