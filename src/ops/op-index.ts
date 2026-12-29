/**
 * Questions about the op store that must not read all of it.
 *
 * `listOps()` parses every op ever run. On the owner's machine that was 5,198
 * records and 449 MB of JSON: 1.9 s on the server's one thread and 840 MB of
 * heap held for the call, to answer "which ops belong to this chat" (14 of
 * them). The phone's view of a chat asked it on every load, and the server ran
 * out of memory in the middle of a build (2026-11-22).
 *
 * This keeps a few facts per op and re-reads an operation.json only when its
 * size or mtime changed. An op read once in a settled state is never looked at
 * again: the state machine has no transition out of one. So a query costs one
 * directory listing, a stat per op still in flight, and a read of the ops it
 * returns. The first pass still reads every record once, one at a time (only
 * the facts are kept); the server warms it in the background at boot, yielding
 * as it goes ({@link warmOpIndex}). A query that arrives before that pass is
 * done finishes it on the calling thread, and says so in the log with who
 * asked ({@link BULK_READ}).
 *
 * The scan is shared with the pre-blessed-secrets check (pre-bless.ts), which
 * was the first to need it and kept its own copy.
 */
import { readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { createLogger } from "../logger.js";
import { opIndexFile, type OpIndexPersistence, type PersistedOpEntry } from "./op-index-cache.js";
import { OPS_BASE, TERMINAL_STATUSES, readOp } from "./op-store.js";
import type { Op } from "./types.js";

const logger = createLogger("ops.op-index");

interface Seen<T> { mtimeMs: number; size: number; value: T | undefined; settled: boolean }

export interface OpScanner<T> {
  /** Every readable op's projection, by id, current as of this call. */
  refresh(): ReadonlyMap<string, T>;
  /** The same first pass, yielding to the event loop every few ops. It runs
   *  once: a second call returns the first one's promise, so a caller that
   *  must not hold the thread can wait for it instead of calling refresh. */
  warm(pause?: () => Promise<void>): Promise<void>;
}

const WARM_BATCH = 50;
/** How long newly settled ops wait before the index file is written: a burst
 *  of them (the first pass on a machine with no file yet) is one write. */
const SAVE_DELAY_MS = 2_000;

/**
 * Records read by one query, on its caller's thread, from which the query is
 * reported. In steady state a query reads the few ops that moved since the
 * last one; this many at once means it paid for the first pass.
 */
export const BULK_READ = 100;

/** One query's own reading of the store: how many records, and how long it held the thread. */
export interface BulkRead { read: number; ms: number }

/**
 * An incremental scan of `opsDir`: `project` is what to keep of an op, and
 * `settled` says the op will never change again. An unreadable record is
 * remembered by its size and mtime and not read again until it changes.
 * With `persist`, settled ops are loaded from it at the start and saved to it
 * as more settle, so a new process reads only the ops that are new or open.
 */
export function createOpScanner<T>(
  opsDir: string,
  read: (opId: string) => Op | null,
  project: (op: Op) => T,
  settled: (op: Op) => boolean,
  onBulkRead: (pass: BulkRead) => void = () => {},
  persist?: OpIndexPersistence<T>,
): OpScanner<T> {
  const seen = new Map<string, Seen<T>>();
  const values = new Map<string, T>();
  let warming: Promise<void> | undefined;
  let reads = 0;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;

  for (const [id, { mtimeMs, size, value }] of persist?.load() ?? []) {
    seen.set(id, { mtimeMs, size, value, settled: true });
    values.set(id, value);
  }
  const settledEntries = function* (): Iterable<[string, PersistedOpEntry<T>]> {
    for (const [id, e] of seen) if (e.settled && e.value !== undefined) yield [id, { mtimeMs: e.mtimeMs, size: e.size, value: e.value }];
  };
  const scheduleSave = (): void => {
    if (!persist || saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = undefined; persist.save(settledEntries()); }, SAVE_DELAY_MS);
    saveTimer.unref?.();
  };

  const visit = (id: string): void => {
    let entry = seen.get(id);
    if (entry?.settled) return;
    let stat;
    try { stat = statSync(join(opsDir, id, "operation.json")); }
    catch { seen.delete(id); values.delete(id); return; } // a folder with no record yet
    if (entry && entry.mtimeMs === stat.mtimeMs && entry.size === stat.size) return;
    const op = read(id);
    reads++;
    entry = { mtimeMs: stat.mtimeMs, size: stat.size, value: op ? project(op) : undefined, settled: !!op && settled(op) };
    seen.set(id, entry);
    if (entry.value === undefined) values.delete(id); else values.set(id, entry.value);
    if (entry.settled && entry.value !== undefined) scheduleSave();
  };

  const list = (): string[] => {
    let ids: string[];
    try { ids = readdirSync(opsDir); } catch { ids = []; } // no ops folder yet
    const present = new Set(ids);
    let pruned = false;
    for (const [id, e] of seen) if (!present.has(id)) { seen.delete(id); values.delete(id); pruned ||= e.settled; }
    if (pruned) scheduleSave(); // a pruned op leaves the file too
    return ids;
  };

  return {
    refresh() {
      const before = reads;
      const started = performance.now();
      for (const id of list()) visit(id);
      if (reads - before >= BULK_READ) onBulkRead({ read: reads - before, ms: performance.now() - started });
      return values;
    },
    warm(pause = () => new Promise<void>((resolve) => setImmediate(resolve))) {
      // One pass, however many ask for it: a later caller waits on the first.
      // It pauses after every WARM_BATCH records it READ, not ops it passed: an
      // op already known as settled costs nothing, and with the index loaded
      // from its file nearly all are. Pausing for them anyway spent 4.3 s of
      // a start waiting behind other work with nothing to read (2026-12-02).
      return (warming ??= (async () => {
        let readSincePause = 0;
        for (const id of list()) {
          const before = reads;
          visit(id);
          readSincePause += reads - before;
          if (readSincePause >= WARM_BATCH) { readSincePause = 0; await pause(); }
        }
      })());
    },
  };
}

/** What a query can ask about an op without reading it. */
export interface OpFacts {
  /** The chat the op belongs to (`op.sessionId`). */
  sessionId?: string;
  /** The session its canonical run is bound to. */
  canonicalSessionId?: string;
  type: string;
  status: Op["status"];
  appUrl?: string;
  /** Not finished: its status or its canonical state can still move. */
  open: boolean;
  /** It waits on other ops. */
  hasDependencies: boolean;
  /** When it last moved, in ms: finished, else started, else created. Absent
   *  when none of those dates can be read. */
  endedAt?: number;
  /** The secret names it pre-blesses (`op.contextPack.secrets.preBlessed`),
   *  which bless only while it is running (pre-bless.ts). */
  preBlessed?: string[];
}

/** What the index keeps of an op, as saved between runs. Raise it whenever
 *  OpFacts, opFactsOf or isSettled changes: a file saved by another version
 *  is not loaded. */
const OP_FACTS_VERSION = "op-facts-2";

const CANONICAL_TERMINAL = new Set(["succeeded", "failed", "cancelled"]);

function lastMovedAt(op: Op): number | undefined {
  const at = Date.parse(op.completedAt || op.startedAt || op.createdAt || "");
  return Number.isFinite(at) ? at : undefined;
}

function isSettled(op: Op): boolean {
  const state = op.canonical?.state;
  return TERMINAL_STATUSES.includes(op.status) && (state === undefined || CANONICAL_TERMINAL.has(state));
}

/** An op's facts: what the index keeps of it. */
export function opFactsOf(op: Op): OpFacts {
  const endedAt = lastMovedAt(op);
  return {
    ...(op.sessionId ? { sessionId: op.sessionId } : {}),
    ...(op.canonical?.sessionId ? { canonicalSessionId: op.canonical.sessionId } : {}),
    type: op.type,
    status: op.status,
    ...(op.appUrl ? { appUrl: op.appUrl } : {}),
    open: !isSettled(op),
    hasDependencies: (op.dependsOn?.length ?? 0) > 0,
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(op.contextPack?.secrets?.preBlessed?.length ? { preBlessed: [...op.contextPack.secrets.preBlessed] } : {}),
  };
}

/**
 * A query read much of the store itself. Each such pause was found by
 * profiling a slow start (2026-11-24, 2026-11-27: the workers snapshot of a
 * page that connected while the server was starting); logged with the frames
 * that asked, the next one names itself. The fix for a caller on the server's
 * thread is to await warmOpIndex() first.
 */
function reportBulkRead(pass: BulkRead): void {
  const askedBy = (new Error().stack ?? "").split("\n").slice(1)
    .filter((frame) => !frame.includes("op-index"))
    .slice(0, 2).map((frame) => frame.trim().replace(/^at /, "")).join(" < ");
  logger.warn(`[op-index] a query read ${pass.read} ops on its own thread in ${Math.round(pass.ms)} ms, before the background pass had them`
    + (askedBy ? ` (asked by ${askedBy})` : ""));
}

let index: OpScanner<OpFacts> | undefined;
/** One index per process, over the store op-store reads (OPS_BASE), with its
 *  settled ops kept beside the store between runs (op-index-cache.ts). */
const theIndex = (): OpScanner<OpFacts> => (index ??= createOpScanner(
  OPS_BASE, readOp, opFactsOf, isSettled, reportBulkRead,
  opIndexFile<OpFacts>(join(dirname(OPS_BASE), "op-index.json"), OP_FACTS_VERSION),
));

/** The ids of the ops on disk now: one directory listing, nothing read. */
export function opIdsOnDisk(): string[] {
  try { return readdirSync(OPS_BASE); } catch { return []; } // no ops folder yet
}

/** The facts of the ops that match, without reading any of them. */
export function opFactsWhere(matches: (facts: OpFacts) => boolean): OpFacts[] {
  const out: OpFacts[] = [];
  for (const facts of theIndex().refresh().values()) if (matches(facts)) out.push(facts);
  return out;
}

/** The ops whose facts match, read fresh from the store, in no set order. */
export function opsWhere(matches: (facts: OpFacts) => boolean): Op[] {
  const out: Op[] = [];
  for (const [id, facts] of theIndex().refresh()) {
    if (!matches(facts)) continue;
    const op = readOp(id);
    if (op) out.push(op);
  }
  return out;
}

/** The ids of the ops whose facts match, without reading any of them. */
export function opIdsWhere(matches: (facts: OpFacts) => boolean): string[] {
  const out: string[] = [];
  for (const [id, facts] of theIndex().refresh()) if (matches(facts)) out.push(id);
  return out;
}

/** The ids of the ops still in flight: what a recovery pass has to look at.
 *  Every other op is finished and can never need recovering. */
export function openOpIds(): string[] {
  return opIdsWhere((facts) => facts.open);
}

/** Fill the index in the background so the first query does not pay for it.
 *  Resolves when that first pass is done; later calls resolve at once. A query
 *  made before then finishes the whole pass in one go on the calling thread. */
export function warmOpIndex(): Promise<void> {
  return theIndex().warm();
}

/** Test seam: forget what was scanned (the store's folder was swapped). */
export function _resetOpIndexForTest(): void {
  index = undefined;
}
