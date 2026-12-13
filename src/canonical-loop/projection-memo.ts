// What a recovery pass has already read about an op, so re-projecting every committed
// turn reads each record once instead of once per turn.
//
// WHY: recovery replays projectTurnCommit for every turn of an op. Each projection asks
// "is this event already in the log?" per message, "is this turn already in the session's
// action ledger?", and totals the op's token usage; each answer re-read the whole log,
// ledger or turn directory. On 2026-12-12 a 1,532-turn chat op (4,621 events) left
// mid-turn by a restart held the server's main thread for minutes on every boot: no
// model list, no phone link. With the memo those answers are lookups.
//
// Only recovery uses one: it holds the op lock for the whole pass, so nothing else
// writes the op's log or ledger rows under it. An owned commit reads fresh, as before.

import { readCanonicalEvents } from "./store.js";
import type { CanonicalEvent } from "./types.js";
import { readSessionActions } from "../ops/action-ledger.js";

export type MemoEvent = Pick<CanonicalEvent, "type" | "body">;

export interface ProjectionMemo {
  /** The op's event log, read once and extended by what the pass emits. */
  events: MemoEvent[];
  /** `${opId}#${turnIdx}` already in each session's action ledger, read on first use. */
  ledgerKeys: Map<string, Set<string>>;
}

export function createProjectionMemo(opId: string): ProjectionMemo {
  return { events: readCanonicalEvents(opId), ledgerKeys: new Map() };
}

const ledgerKey = (opId: string, turnIdx: number) => `${opId}#${turnIdx}`;

function keysFor(memo: ProjectionMemo, sessionId: string): Set<string> {
  let keys = memo.ledgerKeys.get(sessionId);
  if (!keys) {
    keys = new Set(readSessionActions(sessionId).map((row) => ledgerKey(row.opId, row.turnIdx)));
    memo.ledgerKeys.set(sessionId, keys);
  }
  return keys;
}

/** True when the session's action ledger already holds this turn. */
export function memoLedgerHas(memo: ProjectionMemo, sessionId: string, opId: string, turnIdx: number): boolean {
  return keysFor(memo, sessionId).has(ledgerKey(opId, turnIdx));
}

/** Record that this turn was just appended to the session's action ledger. */
export function memoLedgerAdd(memo: ProjectionMemo, sessionId: string, opId: string, turnIdx: number): void {
  keysFor(memo, sessionId).add(ledgerKey(opId, turnIdx));
}
