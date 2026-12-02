// Whether a run an approved caller's turn handed on may start: the canonical
// scheduler asks for every op whose stamp names a caller
// (ops/types.ts OpStartedByOther.peerId) right before it launches the op
// (canonical-loop/scheduler.ts registerCallerWorkAdmission, which boot points
// here: server/index.ts), so every door is covered (a worker submitted, a
// sub-agent or personal agent spawned or asked, a build's workers) without
// each door counting. A throw here (the activity log unwritable) fails that
// op alone, closed (the scheduler's admitCallerWork).
//
// A run counts as one of the caller's turns for the day (activity.ts
// recordPeerWorkStarted), under the same `turnsPerDay` as its asks, once per
// op. Refused, with nothing counted, when the day's turns are used or this
// machine no longer serves the caller (revoked, or serving turned off): a
// revoke cancels what is already running (handed-on-work.ts), and this keeps
// a run queued before it from starting after it.
//
// The caller's own `ask` turn is not counted here, its ask was counted when it
// started (peer-turn.ts): its chat turn, and the worker the turn handed the
// message to in place of answering it (routes/chat/delegation-handoff.ts),
// which its task's record names as the task's op before the op is queued.
import type { Op } from "../ops/types.js";
import { isInteractiveHostOpType } from "../ops/op-store.js";
import { recordPeerWorkStarted } from "./activity.js";
import { peerTurnsPerDay, readMcpServeConfig } from "./config.js";
import { readPeerTaskRecord } from "./peer-task-store.js";

/** Why a handed-on run was refused, as its op's failure says it. */
export interface HandedOnRefusal { code: "caller_not_served" | "caller_daily_limit"; message: string }

/**
 * Null when `op` may start: it is not a caller's handed-on run, or it is and
 * was counted against the caller's day. Otherwise why it may not.
 */
export function admitHandedOnWork(op: Pick<Op, "id" | "type" | "startedBy">): HandedOnRefusal | null {
  const stamp = op.startedBy;
  if (typeof stamp?.peerId !== "string" || isInteractiveHostOpType(op.type)) return null;
  const config = readMcpServeConfig();
  const peer = config.enabled ? config.peers.find((p) => p.id === stamp.peerId) : undefined;
  if (!peer) {
    return { code: "caller_not_served", message: `This machine no longer serves ${stamp.by}, which started this work, so it was not run.` };
  }
  const task = stamp.peerTask ?? "";
  const record = task ? readPeerTaskRecord(task) : null;
  if (record?.peerId === peer.id && record.opId === op.id) return null;
  if (recordPeerWorkStarted(peer, { op: op.id, task, thread: record?.thread ?? "" }, peerTurnsPerDay(peer))) return null;
  return {
    code: "caller_daily_limit",
    message: `${stamp.by}, which started this work, has had the ${peerTurnsPerDay(peer)} turns this machine takes from it in a day, so it was not run.`,
  };
}
