// task_status and task_stop: a caller checks or stops a task an earlier `ask`
// of its own answered with. Another caller's task, an id that is not one and
// a task this machine has no record of all read the same, unknown, so the
// answer tells a caller nothing about anyone else's work.
//
// Where a task stands comes from its running turn while there is one
// (peer-tasks.ts), else from its record (peer-task-store.ts). A record left
// running when this machine stopped (only the process that holds the serve
// port opens tasks, so a running record with no turn here outlived the
// process that ran it) is settled from the op its turn ran as, the way a
// bridge message's reply is recovered (server/inbound-delivery-store.ts):
// finished, its reply is read back from the op, masked and capped as `ask`
// sends one; failed or stopped, the fixed words for that; an op still open
// is still running, or waiting for this machine's owner when it holds a
// card. None of it says anything of the step a turn waits on.
//
// task_stop stops the turn by the controller its slot in the turn lock holds
// (peer-tasks.ts stopPeerTask), never another turn in the thread, and
// cancels the work that turn handed on and ends the background programs it
// started (handed-on-work.ts), also once the turn itself has ended.
//
// Both answer within the caller's own rate (PEER_TURN_LIMITS.taskCallsPerMinute,
// the two together), refused past it and counted as a refused ask is: each
// call reads the disk, and task_stop lists every open op.
import { RateLimiter } from "../app-runtime/rate-limiter.js";
import { createLogger } from "../logger.js";
import { endCallerProcesses, stopHandedOnWork, type CallerProcess } from "./handed-on-work.js";
import { readPeerTaskRecord, TASK_ID_RE, writePeerTaskRecord, type PeerTaskRecord } from "./peer-task-store.js";
import { livePeerTask, stopPeerTask, type PeerTask } from "./peer-tasks.js";
import { maskForPeer, PEER_FAILURE_WORDS, PEER_TURN_LIMITS, peerTaskResult, refusePeer, type PeerAskResult } from "./peer-turn.js";
import type { ServePeer } from "./config.js";

const logger = createLogger("mcp-serve");

const taskCalls = new RateLimiter(PEER_TURN_LIMITS.taskCallsPerMinute, 60_000);

/** Null within the caller's rate for task_status and task_stop; past it, the refusal. */
function overRate(peer: Pick<ServePeer, "id">): PeerAskResult | null {
  if (taskCalls.check(peer.id)) return null;
  return refusePeer(peer, { status: 429, code: "rate_limited", error: `Too many task checks (${PEER_TURN_LIMITS.taskCallsPerMinute} a minute at most).` });
}

/**
 * The background programs the task's turn started: those started from its
 * thread from its start until its end. One turn at a time holds a thread
 * (the turn lock), so none of them is another turn's. A turn that ended with
 * this machine has none: a program runs in the process that started it.
 */
function startedByTurn(task: Pick<PeerTask, "sessionId" | "startedAt" | "endedAt">, running: boolean): (program: CallerProcess) => boolean {
  if (!running && !task.endedAt) return () => false;
  const from = Date.parse(task.startedAt);
  const to = task.endedAt ? Date.parse(task.endedAt) : Infinity;
  return (p) => p.startedBy === task.sessionId && p.startedAt >= from && p.startedAt <= to;
}

const UNKNOWN: PeerAskResult = { status: "refused", code: "unknown_task", error: "You have no task with that id on this machine." };
const BAD_TASK: PeerAskResult = { status: "refused", code: "bad_request", error: "task is the id an earlier ask answered with." };

/** What a caller is told of a turn that stopped when this machine did. */
export const INTERRUPTED_WORDS = "This machine stopped before the turn finished. Ask again.";
/** What a caller is told of a turn it stopped. */
export const STOPPED_BY_CALLER_WORDS = "You stopped this turn.";

function taskArg(args: Record<string, unknown>): string | null {
  return typeof args.task === "string" && TASK_ID_RE.test(args.task) ? args.task : null;
}

/** The caller's own record of the task, or null. */
function ownRecord(peer: Pick<ServePeer, "id">, task: string): PeerTaskRecord | null {
  const record = readPeerTaskRecord(task);
  return record && record.peerId === peer.id ? record : null;
}

function keep(record: PeerTaskRecord): PeerTaskRecord {
  try {
    writePeerTaskRecord({ ...record, updatedAt: new Date().toISOString() });
  } catch (e) {
    logger.warn(`[mcp-serve] could not record how task ${record.task} ended: ${(e as Error).message}`);
  }
  return record;
}

/** Where a record with no running turn here stands, from its turn's op; a
 *  record the op shows ended is settled for good. */
async function settleFromOp(record: PeerTaskRecord): Promise<PeerTaskRecord> {
  if (record.status === "done" || record.status === "failed") return record;
  const { readOp } = await import("../ops/op-store.js");
  const op = record.opId ? readOp(record.opId) : null;
  const state = op?.canonical?.state;
  if (!op || !state) return keep({ ...record, status: "failed", error: INTERRUPTED_WORDS });
  const { extractFinalAssistantText, isTerminalState } = await import("../canonical-loop/index.js");
  if (state === "succeeded") {
    const reply = maskForPeer(extractFinalAssistantText(op.id, PEER_TURN_LIMITS.replyChars * 2), PEER_TURN_LIMITS.replyChars);
    // What the turn read went with the process that ran it, so whether the
    // reply carries the owner's private content is unknown: it is marked so.
    return keep({ ...record, status: "done", reply, private: true });
  }
  if (state === "cancelling" || state === "cancelled") return keep({ ...record, status: "failed", error: PEER_FAILURE_WORDS.stopped });
  if (isTerminalState(state)) return keep({ ...record, status: "failed", error: PEER_FAILURE_WORDS.provider });
  return { ...record, status: op.canonical?.pendingApproval ? "needs_approval" : "running" };
}

/** task_status: where the caller's task stands. */
export async function peerTaskStatus(peer: Pick<ServePeer, "id">, args: Record<string, unknown>): Promise<PeerAskResult> {
  const limited = overRate(peer);
  if (limited) return limited;
  const task = taskArg(args);
  if (!task) return BAD_TASK;
  const live = livePeerTask(peer.id, task);
  if (live) return peerTaskResult({ ...live, task: live.id });
  const record = ownRecord(peer, task);
  return record ? peerTaskResult(await settleFromOp(record)) : UNKNOWN;
}

/** task_stop: stop the caller's task, the work its turn handed on and the
 *  background programs it started. Answers where the task stands after: a
 *  turn that had already ended keeps its answer. */
export async function stopPeerTaskFor(peer: Pick<ServePeer, "id">, args: Record<string, unknown>): Promise<PeerAskResult> {
  const limited = overRate(peer);
  if (limited) return limited;
  const task = taskArg(args);
  if (!task) return BAD_TASK;
  const live = livePeerTask(peer.id, task);
  const record = live ? null : ownRecord(peer, task);
  if (!live && !record) return UNKNOWN;
  if (live) stopPeerTask(live, STOPPED_BY_CALLER_WORDS);
  await stopHandedOnWork((stamp) => stamp.peerId === peer.id && stamp.peerTask === task, "mcp-serve: task_stop");
  await endCallerProcesses(live ? startedByTurn(live, true) : startedByTurn(record!, false), "mcp-serve: task_stop");
  if (live) return peerTaskResult({ ...live, task: live.id });
  const settled = await settleFromOp(record!);
  if (settled.status === "done" || settled.status === "failed") return peerTaskResult(settled);
  return peerTaskResult(keep({ ...settled, status: "failed", error: STOPPED_BY_CALLER_WORDS }));
}
