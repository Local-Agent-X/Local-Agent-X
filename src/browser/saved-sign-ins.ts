/**
 * The sign-ins a server with no desktop app keeps between browsers.
 *
 * On the desktop, "in-app" browsing (the default) runs on one signed-in
 * profile every chat shares. With no desktop app that mode falls back to a
 * fresh context per chat (runtime.ts), so a site the owner signed in to by
 * hand (live-view/) was signed out again as soon as that browser closed. This
 * keeps it: when the owner hands the browser back, what changed in its cookies
 * and site storage since it opened is written to one file, and the next
 * context starts from that file.
 *
 * Only the changes are written. Two chats' browsers can be open at once, each
 * holding the sign-ins as they were when it opened; writing a whole context
 * back would undo what the other one saved in between.
 *
 * The file is written only from a context the owner drove, never from one only
 * the agent used. "isolated" mode, emulated contexts and an own-profile
 * browser (a scheduled job's, a personal agent's) never come through here.
 */
import type { BrowserContext } from "playwright";
import { chmodSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { createLogger } from "../logger.js";

const log = createLogger("browser.saved-sign-ins");

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;
type Cookie = StorageState["cookies"][number];
type Origin = StorageState["origins"][number];

const EMPTY: StorageState = { cookies: [], origins: [] };
const statePath = (): string => join(getLaxDir(), "browser-signed-in-state.json");

/** What each context started from, for the contexts whose sign-ins are kept. */
const seeds = new WeakMap<BrowserContext, StorageState>();
let writing: Promise<void> = Promise.resolve();

export function savedSignIns(): StorageState {
  if (!existsSync(statePath())) return EMPTY;
  try {
    const state = JSON.parse(readFileSync(statePath(), "utf-8")) as Partial<StorageState>;
    return { cookies: state.cookies ?? [], origins: state.origins ?? [] };
  } catch (e) {
    log.warn(`saved sign-ins could not be read, starting signed out: ${(e as Error).message}`);
    return EMPTY;
  }
}

/** Note that `context` was opened on `seed`, so its sign-ins may be saved. */
export function keepSignInsOf(context: BrowserContext, seed: StorageState): void {
  seeds.set(context, seed);
}

const cookieKey = (c: Cookie): string => `${c.name}\n${c.domain}\n${c.path}`;
const originKey = (o: Origin): string => o.origin;

/** `saved` with what changed between `seed` and `now`: added and changed
 *  entries set, entries that are gone removed, everything else left. */
function applyChanges<T>(saved: T[], seed: T[], now: T[], keyOf: (entry: T) => string): T[] {
  const before = new Map(seed.map((e) => [keyOf(e), JSON.stringify(e)]));
  const after = new Map(now.map((e) => [keyOf(e), e]));
  const out = new Map(saved.map((e) => [keyOf(e), e]));
  for (const [key, entry] of after) if (before.get(key) !== JSON.stringify(entry)) out.set(key, entry);
  for (const key of before.keys()) if (!after.has(key)) out.delete(key);
  return [...out.values()];
}

export function mergeSignIns(saved: StorageState, seed: StorageState, now: StorageState): StorageState {
  return {
    cookies: applyChanges(saved.cookies, seed.cookies, now.cookies, cookieKey),
    origins: applyChanges(saved.origins, seed.origins, now.origins, originKey),
  };
}

/** Save what the owner's turn at `context` changed. Does nothing for a context
 *  whose sign-ins are not kept. */
export async function rememberSignIns(context: BrowserContext): Promise<void> {
  if (!seeds.has(context)) return;
  const save = writing.then(async () => {
    const now = await context.storageState({ indexedDB: true });
    const merged = mergeSignIns(savedSignIns(), seeds.get(context) ?? EMPTY, now);
    const temp = `${statePath()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(merged), { mode: 0o600 });
      chmodSync(temp, 0o600);
      renameSync(temp, statePath());
    } catch (e) {
      try { if (existsSync(temp)) unlinkSync(temp); } catch { /* best-effort */ }
      throw e;
    }
    seeds.set(context, now);
  });
  writing = save.catch(() => {});
  return save;
}
