// What other machines and apps had this machine's agent do: one row when a
// peer's turn starts and one when it ends, and one when a run its turn handed
// on starts (a worker, a sub-agent; handed-on-admission.ts), kept so the user
// can see it (the serving panel) and so a peer's turns per day, the handed-on
// runs among them, are counted across restarts.
//
// A row names the peer by its id, the thread and the task, and says how the
// turn ended, with sizes in characters; a handed-on run's row names its op.
// It never holds the message or the reply: the thread itself (a chat in the
// user's list) is where those are.
//
// One fsynced JSONL file per local day under `<lax data dir>/mcp-serve-activity/`,
// appended under a lock (persistence/durable-jsonl.ts), so the count and the
// append of a turn's start are one step and two callers cannot both take the
// day's last turn. Days older than KEEP_DAYS are deleted when a new day's file
// is started. No agent file tool writes here (security/layer/lax-data-catalog.ts,
// "blocked"): removing a file would hand a peer a fresh day's turns.
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { ensureDurableDirectory } from "../persistence/durable-directory.js";
import { readDurableJsonl, updateDurableJsonl } from "../persistence/durable-jsonl.js";
import type { ServePeer } from "./config.js";

/** How a peer's turn ended. */
export type PeerTurnOutcome = "done" | "failed";

export interface PeerActivity {
  at: string;
  peerId: string;
  /** `handed_on`: a run the peer's turn `task` handed on started, op `op`. */
  event: "started" | "ended" | "handed_on";
  task: string;
  thread: string;
  /** The handed-on run's op, on `handed_on`. */
  op?: string;
  /** The message's length, on a start. */
  messageChars?: number;
  /** On an end. */
  outcome?: PeerTurnOutcome;
  /** The reply's length as sent, on an end. */
  replyChars?: number;
}

const ACTIVITY_DIR = "mcp-serve-activity";
const KEEP_DAYS = 30;
const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;

let dirOverride: string | null = null;
let now: () => number = Date.now;

function activityDir(): string {
  return dirOverride ?? join(getLaxDir(), ACTIVITY_DIR);
}

/** The local calendar day, as the user counts "a day". */
function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function isActivity(v: unknown): v is PeerActivity {
  const a = v as PeerActivity;
  return !!a && typeof a.at === "string" && typeof a.peerId === "string"
    && (a.event === "started" || a.event === "ended" || a.event === "handed_on")
    && typeof a.task === "string" && typeof a.thread === "string" && (a.op === undefined || typeof a.op === "string");
}

/** The turns the peer started in a day's rows: its asks and the runs they handed on. */
function turnsIn(rows: readonly PeerActivity[], peerId: string): number {
  return rows.filter((r) => r.peerId === peerId && r.event !== "ended").length;
}

/** Today's file, starting it (and sweeping days past KEEP_DAYS) when it is new. */
function todaysFile(): string {
  const dir = activityDir();
  const path = join(dir, `${localDay(now())}.jsonl`);
  if (existsSync(path)) return path;
  ensureDurableDirectory(dir);
  const oldest = localDay(now() - KEEP_DAYS * 86_400_000);
  for (const name of readdirSync(dir)) {
    if (DAY_FILE.test(name) && name.slice(0, 10) < oldest) {
      try { rmSync(join(dir, name), { force: true }); } catch { /* swept by another writer */ }
    }
  }
  return path;
}

/**
 * Record that a peer's turn starts, unless the peer has had `turnsPerDay`
 * today already: then nothing is written and the answer is false. The count
 * and the append happen under one lock.
 */
export function recordPeerTurnStarted(peer: Pick<ServePeer, "id">, turn: { task: string; thread: string; messageChars: number }, turnsPerDay: number): boolean {
  const row: PeerActivity = { at: new Date(now()).toISOString(), peerId: peer.id, event: "started", ...turn };
  const written = updateDurableJsonl(todaysFile(), isActivity, (rows) => turnsIn(rows, peer.id) >= turnsPerDay ? null : row);
  return written.appended;
}

/** The local day before today, by the calendar, so a day of 23 or 25 hours is not skipped. */
function yesterday(): string {
  const d = new Date(now());
  d.setDate(d.getDate() - 1);
  return localDay(d.getTime());
}

const countsOp = (peerId: string, op: string) => (r: PeerActivity) => r.peerId === peerId && r.event === "handed_on" && r.op === op;

/**
 * Record that a run a peer's turn handed on starts, as one of the peer's
 * turns for the day, unless the peer has had `turnsPerDay` today already:
 * then nothing is written and the answer is false. A run already counted
 * today or yesterday (started again after a retry, a restart, or a wait for a
 * lock or a placement across midnight) is not counted twice; one started
 * again more than a day after it was counted is counted again.
 */
export function recordPeerWorkStarted(peer: Pick<ServePeer, "id">, work: { op: string; task: string; thread: string }, turnsPerDay: number): boolean {
  const row: PeerActivity = { at: new Date(now()).toISOString(), peerId: peer.id, event: "handed_on", task: work.task, thread: work.thread, op: work.op };
  const counted = countsOp(peer.id, work.op);
  const before = join(activityDir(), `${yesterday()}.jsonl`);
  if (existsSync(before) && readDurableJsonl(before, isActivity).some(counted)) return true;
  let admitted = false;
  updateDurableJsonl(todaysFile(), isActivity, (rows) => {
    if (rows.some(counted)) { admitted = true; return null; }
    if (turnsIn(rows, peer.id) >= turnsPerDay) return null;
    admitted = true;
    return row;
  });
  return admitted;
}

/** Record how a peer's turn ended. */
export function recordPeerTurnEnded(peer: Pick<ServePeer, "id">, turn: { task: string; thread: string; outcome: PeerTurnOutcome; replyChars: number }): void {
  const row: PeerActivity = { at: new Date(now()).toISOString(), peerId: peer.id, event: "ended", ...turn };
  updateDurableJsonl(todaysFile(), isActivity, () => row);
}

/** Every row of the last `days` local days, oldest first. */
export function peerActivity(days = KEEP_DAYS): PeerActivity[] {
  const dir = activityDir();
  let names: string[] = [];
  try { names = readdirSync(dir).filter((n) => DAY_FILE.test(n)).sort(); } catch { return []; }
  const oldest = localDay(now() - (days - 1) * 86_400_000);
  return names.filter((n) => n.slice(0, 10) >= oldest).flatMap((n) => readDurableJsonl(join(dir, n), isActivity));
}

// Refused asks are counted in memory only, per peer and refusal code since
// this server started: writing each one would give a peer one fsynced write
// per refused call. The panel reads the counts; a log line notes a peer's
// refusals at most once a minute.
const refusals = new Map<string, Map<string, number>>();
const refusalLoggedAt = new Map<string, number>();
const REFUSAL_LOG_EVERY_MS = 60_000;

/** Count one refused ask. True when it should be logged: the peer's first refusal in a minute. */
export function countPeerRefusal(peer: Pick<ServePeer, "id">, code: string): boolean {
  const codes = refusals.get(peer.id) ?? new Map<string, number>();
  codes.set(code, (codes.get(code) ?? 0) + 1);
  refusals.set(peer.id, codes);
  const last = refusalLoggedAt.get(peer.id) ?? -Infinity;
  if (now() - last < REFUSAL_LOG_EVERY_MS) return false;
  refusalLoggedAt.set(peer.id, now());
  return true;
}

/** Drop the refusal counts of every peer `kept` no longer names (revoked). */
export function forgetPeerRefusals(kept: (peerId: string) => boolean): void {
  for (const peerId of [...refusals.keys(), ...refusalLoggedAt.keys()]) {
    if (kept(peerId)) continue;
    refusals.delete(peerId);
    refusalLoggedAt.delete(peerId);
  }
}

/** A peer's refused asks since this server started, by refusal code. */
export function peerRefusals(peer: Pick<ServePeer, "id">): Record<string, number> {
  return Object.fromEntries(refusals.get(peer.id) ?? []);
}

/** Test seams: where the log lives and what time it is. */
export function _setPeerActivityForTest(opts: { dir?: string | null; clock?: () => number }): void {
  if (opts.dir !== undefined) dirOverride = opts.dir;
  if (opts.clock) now = opts.clock;
}

export function _resetPeerActivityForTest(): void {
  dirOverride = null;
  now = Date.now;
  refusals.clear();
  refusalLoggedAt.clear();
}
