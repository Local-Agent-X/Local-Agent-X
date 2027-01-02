// Who started the work an op belongs to, when it was someone other than the
// owner (Op.startedBy): a person on a bridge, another Agent X or an app on
// this computer. A chat turn they start is stamped when its op is made
// (canonical-loop/chat-runner/create-op.ts), and every op that work submits,
// spawns, wakes or asks carries the stamp on (ops/delegation.ts
// delegationFrom, passed at every spawn door: ops/spawn-doors.test.ts), so a
// background worker or a sub-agent that outlives the turn, or one its own
// workers start, is still theirs. So is a run the owner started once their
// work put words into it (a message or a new instruction to it): from then on
// it is theirs (canonical-loop/control-api-messaged-by.ts, the op's
// `canonical.messagedBy`), and so is every op below it.
//
// Work that has an op id but no op record of its own (a build orchestration,
// auto-build/orchestrator/manager.ts) notes its starter here while it runs,
// so the workers it starts read it the same way (noteWorkStarter).
//
// The gates that decide by who asked (tool-execution/who-asked.ts) read it
// for a call with no turn of its own on record: a background task, a
// scheduled job, an API run. A lineage that cannot be read to its end is
// never taken for the owner's: it answers LINEAGE_UNREADABLE, and who-asked
// asks rather than answer that no-one did.
import { createLogger } from "../logger.js";
import { readOp } from "./op-store.js";
import { OP_TYPE } from "./op-types.js";
import { listOpsForSession } from "./session-bridge.js";
import type { Op, OpStartedByOther } from "./types.js";

const logger = createLogger("ops.op-starter");

/** How far up the spawn lineage a lookup walks; deeper is not a real chain. */
export const MAX_HOPS = 32;

/** A lineage that could not be read to its end: an op record that would not
 *  read, a lineage that loops back on itself, or one past MAX_HOPS. */
export const LINEAGE_UNREADABLE = "unreadable" as const;

/** Who started the work, as rootStarterOf answers it. */
export type RootStarter = OpStartedByOther | null | typeof LINEAGE_UNREADABLE;

/** `starter` as an op records it: only someone other than the owner is
 *  recorded, with the approved caller and its task when an `ask` started it. */
export function opStarterStamp(
  starter: { who: string; by?: string; peerId?: unknown; peerTask?: unknown } | null | undefined,
): OpStartedByOther | undefined {
  if (starter?.who !== "other" || typeof starter.by !== "string") return undefined;
  return {
    who: "other", by: starter.by,
    ...(typeof starter.peerId === "string" ? { peerId: starter.peerId } : {}),
    ...(typeof starter.peerTask === "string" ? { peerTask: starter.peerTask } : {}),
  };
}

/** Work with an op id and no op record, by id: who started it, while it runs. */
const unrecordedWork = new Map<string, OpStartedByOther>();

/** Work `id` (no op record of its own) was started by someone other than the
 *  owner: the ops it starts read it as their root while it runs. */
export function noteWorkStarter(id: string, stamp: OpStartedByOther): void {
  unrecordedWork.set(id, stamp);
}

/** Work `id` ended. */
export function forgetWorkStarter(id: string): void {
  unrecordedWork.delete(id);
}

/** The ops a worker runs in, by the session its tools run as: a delegated worker's is
 *  its op's id, a spawned agent's the one its run is tracked under. For a call that says
 *  only the session (one through the Claude CLI, routes/mcp.ts); empty for a chat. */
export function opsRunningAs(sessionId: string): string[] {
  const read = (id: string): Op | null | undefined => { try { return readOp(id); } catch { return undefined; } };
  // One that can't be read counts: who started it can't be read either (rootStarterOf).
  return [
    ...(read(sessionId) !== null ? [sessionId] : []),
    ...listOpsForSession(sessionId).filter((id) => { const op = read(id); return op === undefined || op?.type === OP_TYPE.agentSpawn; }),
  ];
}

/** Whether op `opId`, or a turn up its spawn lineage, came from the paired phone
 *  (Op.fromPhone). Undefined when there is no such op to read; false for a lineage
 *  that ends, loops or cannot be read before one says so. */
export function opCameFromPhone(opId: string | undefined): boolean | undefined {
  const seen = new Set<string>();
  let id = opId;
  while (id && !seen.has(id) && seen.size < MAX_HOPS) {
    seen.add(id);
    let op: Op | null = null;
    try { op = readOp(id); } catch { return false; }
    if (!op && id === opId) return undefined;
    if (op?.fromPhone) return true;
    id = op?.parentOpId;
  }
  return opId ? false : undefined;
}

/** Logged once per op id, so a gate asked on every call does not flood the log. */
const reported = new Set<string>();

function unreadable(opId: string, why: string): typeof LINEAGE_UNREADABLE {
  if (!reported.has(opId)) {
    reported.add(opId);
    logger.warn(`[who-asked] op ${opId}'s lineage could not be read (${why}): its calls are treated as unrecorded`);
  }
  return LINEAGE_UNREADABLE;
}

/**
 * Who started the work op `opId` belongs to, when someone other than the
 * owner did: its own stamp (or whoever else put words into it), else the
 * first one up its spawn lineage
 * (parentOpId), which covers an op made before the stamp was carried, else
 * the noted starter of work with no record. Null for the owner's work, a
 * lineage that ends at an op no longer on record, or no op.
 * LINEAGE_UNREADABLE when the lineage could not be read to its end.
 */
export function rootStarterOf(opId: string | undefined): RootStarter {
  const seen = new Set<string>();
  let id = opId;
  while (id) {
    if (seen.has(id)) return unreadable(opId!, "it loops back on itself");
    if (seen.size >= MAX_HOPS) return unreadable(opId!, `it is longer than ${MAX_HOPS} ops`);
    seen.add(id);
    let op: Op | null = null;
    try { op = readOp(id); } catch (e) { return unreadable(opId!, `op ${id} would not read: ${(e as Error).message}`); }
    const stamp = opStarterStamp(op?.startedBy) ?? opStarterStamp(op?.canonical?.messagedBy) ?? (op ? undefined : unrecordedWork.get(id));
    if (stamp) return stamp;
    id = op?.parentOpId;
  }
  return null;
}
