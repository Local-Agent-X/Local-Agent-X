/**
 * Delegation lineage for tasks one agent writes for another (agent_spawn,
 * op_submit). Such a task is the parent model's paraphrase of the user, so the
 * instruction ledger never mines it for bans; the child inherits the bans
 * recorded on the op that wrote it. Reading the paraphrase turned a release
 * worker's own "never read credentials" into a ban on reading its repo, and
 * dropped any real constraint the parent forgot to repeat.
 */
import { getOpLedger, isEnforcedPlanMode, PLAN_MODE_PROHIBITIONS } from "../canonical-loop/public/plan-ledger.js";
import { readOp, isInteractiveHostOpType } from "./op-store.js";
import { listOpsForSession } from "./session-bridge.js";
import { LINEAGE_UNREADABLE, MAX_HOPS, opCameFromPhone, opsRunningAs, opStarterStamp, rootStarterOf, type RootStarter } from "./op-starter.js";
import { turnCameFromPhone, turnStarterOf } from "../session/turn-starter.js";
import type { TaskDelegation } from "./types.js";

/**
 * The op delegating from `sessionId`: the trusted calling op the executor
 * stamps (`_operationId`) when there is one, else the session's live
 * interactive turn (chat_turn / voice_turn), or the op a worker's session runs
 * in. Never a guess among other live ops — a peer worker's bans are not the
 * caller's.
 */
export function delegatingOpId(sessionId: string, callerOpId?: string): string | undefined {
  if (callerOpId) return callerOpId;
  if (!sessionId) return undefined;
  for (const id of listOpsForSession(sessionId)) {
    const op = readOp(id);
    if (op && (op.status === "running" || op.status === "pending") && isInteractiveHostOpType(op.type)) {
      return op.id;
    }
  }
  return opsRunningAs(sessionId)[0];
}

/** Who started the work a call from `sessionId` belongs to, when it was
 *  someone other than the owner: the session's running turn, else the
 *  delegating op's lineage (op-starter.ts). Null for the owner's work or the
 *  app's; LINEAGE_UNREADABLE when the lineage could not be read to its end.
 *  What a spawned op carries on, and what a call that puts words into
 *  another run stamps on it (agency/handler.ts). */
export function delegatingStarter(sessionId: string, callerOpId?: string): RootStarter {
  return opStarterStamp(turnStarterOf(sessionId)) ?? rootStarterOf(delegatingOpId(sessionId, callerOpId));
}

/** Whether the work a call from `sessionId` (op `callerOpId`) belongs to came from
 *  the paired phone: the turn that asks or the one that started the worker that
 *  asks, by their ops; the session's turn itself when it has no op on record. */
export function workCameFromPhone(sessionId: string, callerOpId?: string): boolean {
  return opCameFromPhone(delegatingOpId(sessionId, callerOpId)) ?? turnCameFromPhone(sessionId);
}

/** Whether op `opId` is work a call from `sessionId` (op `callerOpId`)
 *  started: one of the session's ops, the calling op, or an op below either
 *  in the spawn lineage (parentOpId). What work someone other than the owner
 *  started may inspect, stop or redirect (ops/tools/op-reach.ts); a lineage
 *  that cannot be read to its end is not the caller's. */
export function opInCallersWork(opId: string, sessionId: string, callerOpId?: string): boolean {
  const own = new Set(sessionId ? listOpsForSession(sessionId) : []);
  if (callerOpId) own.add(callerOpId);
  const seen = new Set<string>();
  let id: string | undefined = opId;
  while (id && !seen.has(id) && seen.size < MAX_HOPS) {
    if (own.has(id)) return true;
    seen.add(id);
    try { id = readOp(id)?.parentOpId; } catch { return false; }
  }
  return false;
}

/** What a run started from a planning chat is told its ban comes from. */
export const PLAN_MODE_PHRASE = "plan mode is on: no file changes until the user approves the plan";

/** Snapshot the delegating op's recorded bans for the task it is writing. An
 *  unidentifiable delegator inherits nothing — the ledger fails open. Who
 *  started the work is carried too, when it was someone other than the owner:
 *  the session's running turn, else the delegating op's lineage
 *  (op-starter.ts), so the new op is theirs whoever runs it. Every spawn
 *  door passes it (spawn-doors.test.ts). */
export function delegationFrom(sessionId: string, callerOpId?: string): TaskDelegation {
  const parentOpId = delegatingOpId(sessionId, callerOpId);
  const ledger = parentOpId ? getOpLedger(parentOpId) : undefined;
  const root = delegatingStarter(sessionId, parentOpId);
  // An unreadable lineage stamps nothing: the new op's parentOpId leads back
  // to it, so its calls read it as unreadable too.
  const startedBy = root === LINEAGE_UNREADABLE ? undefined : root ?? undefined;
  // Enforced plan mode is a standing ban on the session, not on an op, and
  // the run a spawn starts is another session, which the plan-mode gate does
  // not see: a planning chat could hand a worker the changes it may not make
  // itself. The ban rides down with the op's own, so it holds for every run
  // below this one too.
  const planning = !!sessionId && isEnforcedPlanMode(sessionId);
  return {
    ...(parentOpId ? { parentOpId } : {}),
    ...(startedBy ? { startedBy } : {}),
    inheritedConstraints: {
      prohibitions: [...new Set([...(ledger?.prohibitions ?? []), ...(planning ? PLAN_MODE_PROHIBITIONS : [])])],
      phrases: [...(ledger?.phrases ?? []), ...(planning ? [PLAN_MODE_PHRASE] : [])],
    },
  };
}
