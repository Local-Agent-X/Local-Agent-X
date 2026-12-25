/**
 * What each agent working in parallel is changing (ADR 0007 §1): one holder
 * per (session, repo), each holding claims on repo-relative paths.
 *
 * A **holder** is a chat or a worker (sub-agent, fan-out worker, auto-build
 * chunk, autopilot round, self-edit), keyed by the session its tool calls run
 * in. Claims are **written** (every file a successful write touched, recorded
 * by the tool pipeline, claim-clash-gate.ts) or **declared** (`work_note` with
 * `claim: true`, or a spawn's declared area).
 *
 * **Liveness rides the op lease**, never a second heartbeat: a holder whose op
 * is running with a fresh lease is `active`. Past that, a chat stays `idle`
 * (still on its task between messages) for CHAT_IDLE_HOLD_MS after its last
 * activity, any holder is `recent` for RECENT_MS, and then it is gone (its
 * file is swept on the next read).
 *
 * **Storage:** one JSON file per holder under `<lax dir>/coordination/holders/`,
 * written only by the process running that holder, so parallel workers in
 * child processes never race on a shared file. Readers list the folder,
 * cached for a second per process.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { isListedChat } from "../session/remove.js";
import type { SessionMetadata } from "../memory/session-metadata-cache.js";
import { atomicWriteFileSync, ensureDirFor } from "../util/json-store.js";
import { readOp } from "../ops/op-store.js";
import { ofAutonomousBuild } from "../ops/op-types.js";
import type { Op } from "../ops/types.js";
import { isLeaseExpired } from "../canonical-loop/public/op-facts.js";
import { locateInRepo } from "./repo-locate.js";
import { normRepoPath, repoPathsOverlap } from "./path-overlap.js";
import { errandRootOf } from "../browser/session-owner-registry.js";
import { isSentByApp } from "../chat-ws/app-message-text.js";
import { runNameOfSession } from "./running-workers.js";

export const CHAT_IDLE_HOLD_MS = 30 * 60_000;
export const RECENT_MS = 2 * 60 * 60_000;
export const WORKER_START_GRACE_MS = 5 * 60_000;
const MAX_CLAIMS = 200;
const READ_CACHE_MS = 1_000;

export interface PathClaim {
  /** Repo-relative, `/`-separated, as the agent named it. */
  path: string;
  source: "declared" | "written";
  since: string;
  /** For a written file: its size and mtime right after this holder's last
   *  write. A file still in that state was last written by this holder, which
   *  is how a change seen later in a shared folder is credited to the agent
   *  that made it and not to whoever looked next (`lastWrittenByOther`). */
  left?: string;
}

export interface WorkHolder {
  v: 1;
  sessionId: string;
  repoKey: string;
  /** The checkout this holder writes: a worktree or the main folder. */
  checkout: string;
  kind: "chat" | "worker";
  displayName: string;
  /** One line: what it is doing. */
  task: string;
  opId?: string;
  parentOpId?: string;
  /** The chat this holder works for, when another started it (a build's
   *  worker, a spawned helper): recorded from the session-owner registry at
   *  write time, so a process that never ran it, and the panel after the run
   *  ended, still know whose errand it was. */
  worksFor?: string;
  claims: PathClaim[];
  lastActiveAt: string;
}

export type HolderState = "active" | "idle" | "recent" | "gone";

export interface HolderView extends WorkHolder { state: HolderState }

let dirOverride: string | null = null;
let now: () => number = Date.now;
// Looked up at call time: a module that mocks the op store need not name readOp.
let opReader: ((opId: string) => Op | null) | null = null;
const readOpFor = (opId: string): Op | null => (opReader ?? readOp)(opId);
// When this server process started; a test sets its own.
const PROCESS_STARTED_AT = Date.now() - process.uptime() * 1000;
let startedAtOverride: number | null = null;
const serverStartedAt = (): number => startedAtOverride ?? PROCESS_STARTED_AT;

function holdersDir(): string {
  return dirOverride ?? join(getLaxDir(), "coordination", "holders");
}

function fileOf(sessionId: string, repoKey: string): string {
  const id = createHash("sha256").update(`${sessionId}\0${repoKey}`).digest("hex").slice(0, 32);
  return join(holdersDir(), `${id}.json`);
}

let cache: { at: number; holders: WorkHolder[] } | null = null;

function readAll(): WorkHolder[] {
  if (cache && now() - cache.at < READ_CACHE_MS) return cache.holders;
  const dir = holdersDir();
  const holders: WorkHolder[] = [];
  let names: string[] = [];
  try { names = readdirSync(dir).filter((n) => n.endsWith(".json")); } catch { /* no holders yet */ }
  for (const name of names) {
    try {
      const h = JSON.parse(readFileSync(join(dir, name), "utf8")) as WorkHolder;
      if (h && h.v === 1 && typeof h.sessionId === "string" && Array.isArray(h.claims)) holders.push(h);
    } catch { /* a file mid-write by another process, or torn: skip this read */ }
  }
  cache = { at: now(), holders };
  return holders;
}

function write(h: WorkHolder): void {
  const file = fileOf(h.sessionId, h.repoKey);
  ensureDirFor(file);
  atomicWriteFileSync(file, JSON.stringify(h));
  cache = null;
  notifyClaimsChanged();
}

/** Whether one holder works for the other: an agent a chat started (a build's
 *  worker, a spawned helper) edits the chat's files on its behalf, which is
 *  not two chats colliding. The session-owner registry maps a run's session to
 *  the chat it was started from, flattened to the root, while the run lives. */
export function onSameErrand(a: string, b: string): boolean {
  return worksForOf(a) === b || worksForOf(b) === a;
}

function worksForOf(sessionId: string): string | undefined {
  return errandRootOf(sessionId) ?? readAll().find((h) => h.sessionId === sessionId && h.worksFor)?.worksFor;
}

/** What a holder written now records as its errand: the registry's, else
 *  what it recorded under the same op (a new op on a reused id starts clean). */
function worksForNow(sessionId: string, opId: string | undefined, prior: WorkHolder | undefined): { worksFor?: string } {
  const root = errandRootOf(sessionId) ?? (prior && (!opId || prior.opId === opId) ? prior.worksFor : undefined);
  return root && root !== sessionId ? { worksFor: root } : {};
}

/** Two workers of one build: build workers (ops/types.ts routing.buildWorker)
 *  in the same project, which runs one build at a time. The build plans their
 *  files, gives each its own copy, and merges or reconciles what they share,
 *  so an overlap between them is the build's to handle, not the owner's: the
 *  AGENTS panel flagged "same files" between Shop Helper's chunks 2 and 3,
 *  which held different files in one folder (2026-11-27). Only the panel reads
 *  this; a worker is still told at write time (findClashes). */
export function sameBuild(a: WorkHolder, b: WorkHolder): boolean {
  return a.repoKey === b.repoKey && bothBuildWorkers(a.opId, b.opId);
}

/** Both ops are a build's own agents, builders or reviewers (ops/op-types.ts ofAutonomousBuild). */
function bothBuildWorkers(a: string | undefined, b: string | undefined): boolean {
  const builds = (opId: string | undefined) => !!opId && ofAutonomousBuild(readOpFor(opId));
  return builds(a) && builds(b);
}

/**
 * A worker paused before this server started. A spawned run is driven from
 * inside the server that started it, so that run cannot go on: the build
 * replaces it with a new worker, and its op stays "paused" for good. Counted
 * as working, two of them sat in the panel as "working now" with same-files
 * warnings against their own build's skeptic, and the build's lead spent a
 * turn finding out whether dead workers were blocking it (Shop Helper,
 * 2026-11-28). A chat's paused turn is the user's to resume and still counts.
 */
function pausedBeforeThisServer(h: WorkHolder, op: Op): boolean {
  return h.kind === "worker" && op.status === "paused" && Date.parse(h.lastActiveAt) < serverStartedAt();
}

/** Whether a holder is working now, between messages, lately, or gone. */
export function holderState(h: WorkHolder): HolderState {
  const op = h.opId ? readOpFor(h.opId) : null;
  const working = op && ["pending", "running", "paused", "needs-input"].includes(op.status) && !isLeaseExpired(op) && !pausedBeforeThisServer(h, op);
  if (working) return "active";
  const age = now() - Date.parse(h.lastActiveAt);
  // A worker that declared its area at spawn has no op on record until its
  // first tool call: it is starting, not gone.
  if (h.kind === "worker" && !h.opId && age <= WORKER_START_GRACE_MS) return "active";
  if (h.kind === "chat" && age <= CHAT_IDLE_HOLD_MS) return "idle";
  return age <= RECENT_MS ? "recent" : "gone";
}

/** A claim can outlive its temporary worktree, even after another repo takes
 *  the path: it then holds nothing in its repo, for the panel, the merge
 *  overlap check, the other-agents block or a work assignment. */
function stillItsCheckout(h: WorkHolder): boolean {
  return locateInRepo(join(h.checkout, ".work-claim"), h.checkout)?.repoKey === h.repoKey;
}

/** Every holder that is not gone and still in its checkout, with its state; sweeps the gone ones. */
export function liveHolders(repoKey?: string): HolderView[] {
  const out: HolderView[] = [];
  for (const h of readAll()) {
    if (repoKey && h.repoKey !== repoKey) continue;
    const state = holderState(h);
    if (state === "gone") {
      try { rmSync(fileOf(h.sessionId, h.repoKey), { force: true }); cache = null; } catch { /* another reader swept it */ }
      continue;
    }
    if (!stillItsCheckout(h)) continue;
    out.push({ ...h, state });
  }
  return out;
}

/** A holder's name for the user: a chat by its title in the chat list, a
 *  worker by its run's name (recordClaims), or its task when it has none. Null for a chat that is no longer in the lists. A chat
 *  used to be named by the first words of the turn that started its work, so
 *  the strip showed names the sidebar never did (2026-11-20). */
export type HolderNames = (h: Pick<WorkHolder, "kind" | "sessionId" | "displayName">) => string | null;

export function holderNamesFrom(sessions: SessionMetadata[]): HolderNames {
  const titles = new Map(sessions.filter(isListedChat).map((m) => [m.id, m.title]));
  return (h) => {
    if (h.kind !== "chat") return h.displayName;
    const title = titles.get(h.sessionId);
    return title === undefined ? null : title || h.displayName;
  };
}

const AS_RECORDED: HolderNames = (h) => h.displayName;

/** The live holders under their names, without the chats that were deleted. */
export function namedHolders(names: HolderNames = AS_RECORDED): HolderView[] {
  return liveHolders().flatMap((h) => {
    const displayName = names(h);
    return displayName === null ? [] : [{ ...h, displayName }];
  });
}

/** What a holder is called when nothing names it: its task's first line, as
 *  a person would title it. The first 60 characters of the whole prompt ran
 *  the title into the prompt's next section ("Chunk 3/13: Matching ## Working
 *  directory Your project root", 2026-11-22). */
export function taskTitle(task: string): string {
  const first = task.split(/\r?\n/).map((line) => line.replace(/^[#>\s]+/, "").trim()).find((line) => line.length > 0) ?? "";
  return first.slice(0, 60);
}

/** A chat turn the app started (a build decision for the build's lead, a
 *  background op's report) names no task: the holder keeps the one the user
 *  typed. The AGENTS card showed a build lead's chat as "(Sent by the app, not
 *  typed by the user: a build decision is waiting.)" (label-check-sol, 2026-11-25). */
function describeFromOp(opId: string | undefined): Pick<WorkHolder, "kind" | "task" | "parentOpId"> & { title: string } {
  const op = opId ? readOpFor(opId) : null;
  const raw = op?.lane === "interactive" && isSentByApp(op.task ?? "") ? "" : op?.task ?? "";
  const task = raw.replace(/\s+/g, " ").trim().slice(0, 160);
  return { kind: op && op.lane !== "interactive" ? "worker" : "chat", task, title: taskTitle(raw), ...(op?.parentOpId ? { parentOpId: op.parentOpId } : {}) };
}

export interface ClaimInput {
  sessionId: string;
  opId?: string;
  /** Absolute paths. */
  paths: string[];
  source: PathClaim["source"];
  /** The session's project folder, for files in no git repo. */
  fallbackRoot?: string;
  displayName?: string;
  /** For a claim made before the holder's op exists (a spawn's declared area). */
  kind?: WorkHolder["kind"];
}

/** Record claims on `paths`, one holder per repo they fall in. */
export function recordClaims(input: ClaimInput): void {
  const byRepo = new Map<string, { checkout: string; rels: string[] }>();
  for (const p of input.paths) {
    const place = locateInRepo(p, input.fallbackRoot);
    if (!place) continue;
    const entry = byRepo.get(place.repoKey) ?? { checkout: place.checkout, rels: [] };
    entry.rels.push(place.rel);
    byRepo.set(place.repoKey, entry);
  }
  if (byRepo.size === 0) return;
  const stamp = new Date(now()).toISOString();
  const described = describeFromOp(input.opId);
  for (const [repoKey, { checkout, rels }] of byRepo) {
    const prior = readAll().find((h) => h.sessionId === input.sessionId && h.repoKey === repoKey);
    const claims = mergeClaims(prior?.claims ?? [], rels, input.source, stamp, checkout);
    write({
      v: 1, sessionId: input.sessionId, repoKey, checkout,
      kind: input.opId ? described.kind : input.kind ?? prior?.kind ?? described.kind,
      // A spawned run goes by its own name here as on its card. Named by its
      // task's first line, every worker of a spawner that opens each brief
      // with the same paragraph had the same name, and a clash read "same
      // files as How this harness works (…): your harne, How this harness
      // works (…): your harne" (2026-12-23).
      displayName: input.displayName ?? runNameOfSession(input.sessionId) ?? prior?.displayName ?? (described.title || input.sessionId),
      task: described.task || prior?.task || "",
      ...(input.opId ? { opId: input.opId } : prior?.opId ? { opId: prior.opId } : {}),
      ...(described.parentOpId ? { parentOpId: described.parentOpId } : {}),
      ...worksForNow(input.sessionId, input.opId ?? prior?.opId, prior),
      claims, lastActiveAt: stamp,
    });
  }
}

/** A file's size and mtime, or "gone". */
export function fileState(absPath: string): string {
  try {
    const st = statSync(absPath);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return "gone";
  }
}

function mergeClaims(prior: PathClaim[], rels: string[], source: PathClaim["source"], stamp: string, checkout: string): PathClaim[] {
  const out = [...prior];
  for (const rel of rels) {
    const key = normRepoPath(rel);
    const at = out.findIndex((c) => normRepoPath(c.path) === key);
    const left = source === "written" ? { left: fileState(join(checkout, rel)) } : {};
    // A written claim on a path declared earlier keeps its earlier `since`.
    if (at >= 0) { if (source === "written") out[at] = { ...out[at], source, ...left }; continue; }
    out.push({ path: rel, source, since: stamp, ...left });
  }
  return out.slice(-MAX_CLAIMS);
}

/** Whether `absPath` is still as another agent in the same checkout left it:
 *  the change is theirs, already claimed, and not `sessionId`'s to be credited
 *  with for having looked at the folder afterwards. */
export function lastWrittenByOther(sessionId: string, absPath: string, fallbackRoot?: string): boolean {
  const place = locateInRepo(absPath, fallbackRoot);
  if (!place) return false;
  const target = normRepoPath(place.rel);
  const state = fileState(absPath);
  return readAll().some((h) => h.sessionId !== sessionId && h.repoKey === place.repoKey && sameDir(h.checkout, place.checkout)
    && h.claims.some((c) => c.left === state && normRepoPath(c.path) === target));
}

/** A turn of `sessionId` started on `opId`: its holders are current again. */
export function touchHolders(sessionId: string, opId: string, displayName?: string): void {
  const stamp = new Date(now()).toISOString();
  const described = describeFromOp(opId);
  for (const h of readAll()) {
    if (h.sessionId !== sessionId) continue;
    write({ ...h, worksFor: undefined, opId, lastActiveAt: stamp, ...worksForNow(sessionId, opId, h), ...(described.task ? { task: described.task } : {}), ...(displayName ? { displayName } : {}) });
  }
}

const sessionOps = new Map<string, string>();

/** A tool call of `sessionId` ran under `opId`: attach it to the session's
 *  holders if they do not carry it yet (a claim declared at spawn has none). */
export function noteSessionOp(sessionId: string, opId: string | undefined): void {
  if (!opId || sessionOps.get(sessionId) === opId) return;
  if (sessionOps.size >= 2_000) sessionOps.clear();
  sessionOps.set(sessionId, opId);
  if (holdersOfSession(sessionId).some((h) => h.opId !== opId)) touchHolders(sessionId, opId);
}

export interface Clash {
  /** The repo-relative path this call writes. */
  path: string;
  other: HolderView;
  /** The other holder's claim it overlaps. */
  claim: PathClaim;
  /** Both write the same checkout: the clash is now, not at merge. */
  sameCheckout: boolean;
  /** The writer and the other holder are workers of one build, which plans
   *  their files and settles what they share (sameBuild): never the owner's
   *  question. Known only when the caller says which op is writing. */
  sameBuild: boolean;
}

/** Other live holders whose claims overlap the files `sessionId` is about to
 *  write. `writerOpId`: the op making the write, for `sameBuild`. */
export function findClashes(sessionId: string, absPaths: string[], fallbackRoot?: string, writerOpId?: string): Clash[] {
  const out: Clash[] = [];
  for (const p of absPaths) {
    const place = locateInRepo(p, fallbackRoot);
    if (!place) continue;
    const target = normRepoPath(place.rel);
    for (const other of liveHolders(place.repoKey)) {
      if (other.sessionId === sessionId || onSameErrand(other.sessionId, sessionId)) continue;
      const claim = other.claims.find((c) => repoPathsOverlap(normRepoPath(c.path), target));
      if (!claim) continue;
      out.push({ path: place.rel, other, claim, sameCheckout: sameDir(other.checkout, place.checkout), sameBuild: bothBuildWorkers(writerOpId, other.opId) });
    }
  }
  return out;
}

function sameDir(a: string, b: string): boolean {
  const n = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "linux" ? n(a) === n(b) : n(a).toLowerCase() === n(b).toLowerCase();
}

/** The repos `sessionId` holds claims in. */
export function holdersOfSession(sessionId: string): WorkHolder[] {
  return readAll().filter((h) => h.sessionId === sessionId);
}

// ── change notification ──

let notifyTimer: ReturnType<typeof setTimeout> | null = null;
let onChanged: (() => void) | null = null;

/** Called (debounced) after any holder changes in this process. */
export function setClaimsChangedListener(fn: (() => void) | null): void {
  onChanged = fn;
}

function notifyClaimsChanged(): void {
  if (!onChanged || notifyTimer) return;
  notifyTimer = setTimeout(() => { notifyTimer = null; try { onChanged?.(); } catch { /* a listener never breaks a write */ } }, 250);
  notifyTimer.unref?.();
}

/** Test seams: the folder, the clock and the op reader. */
export function _setWorkClaimsForTest(opts: { dir?: string | null; clock?: () => number; readOp?: (id: string) => Op | null; serverStartedAt?: number }): void {
  if (opts.dir !== undefined) dirOverride = opts.dir;
  if (opts.serverStartedAt !== undefined) startedAtOverride = opts.serverStartedAt;
  if (opts.clock) now = opts.clock;
  if (opts.readOp) opReader = opts.readOp;
  cache = null;
}

export function _resetWorkClaimsForTest(): void {
  dirOverride = null; now = Date.now; opReader = null; cache = null; startedAtOverride = null; sessionOps.clear();
  if (notifyTimer) clearTimeout(notifyTimer);
  notifyTimer = null; onChanged = null;
}

