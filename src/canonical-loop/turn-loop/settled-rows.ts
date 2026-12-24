/**
 * The rows of a turn's view where the conversation is settled: everything up
 * to one is sent again, byte for byte, by the requests that follow, whatever
 * happens to the rows after it (TurnInput.cacheFrontierMessageIds).
 *
 * A conversation's past is reshaped once per message, and only the newest
 * finished turn is touched: its tool output is stubbed, its spent app request
 * shortened, its print-only shell calls dropped, and the reasoning the model
 * sent with it is not sent back (context-manager/checkpoint-history.ts
 * applyCheckpoint, adapters/row-reasoning.ts). So the view of message N+1
 * equals the view of message N up to the row before the turn that was newest
 * when N was sent, and no further. That row is a settled turn end.
 *
 * A provider that caches by explicit breakpoints reads back only what an
 * earlier request marked. The end of the conversation, which every request
 * marks, is never such a row for the next message: the turn it closes is
 * reshaped first. Measured 2026-12-24 on a 150-row chat on the subscription:
 * each new message read the tools and the fixed system text from cache and
 * wrote the whole conversation again. With the two newest settled turn ends
 * marked on a message's first request, the earlier is the row the message
 * before marked as its later one, so everything up to it is read; the later
 * is written for the message after. What is written again is the last two
 * turns, not the conversation.
 */
import type { CanonicalMessage } from "../contract-types.js";
import { isHarnessRowKind } from "../../harness-rows.js";
import { isSeededHistoryRow } from "../public/message-ids.js";

/** A row of the history the op was seeded with that starts a turn: a message
 *  from the person or the app, not a row the harness added beside one. The
 *  same line the per-message reshaping is drawn on
 *  (context-manager/prune-tool-results.ts lastTurnStart). */
function startsFinishedTurn(m: CanonicalMessage): boolean {
  if (m.role !== "user" || !isSeededHistoryRow(m.messageId)) return false;
  const kind = (m.content as { kind?: unknown } | null | undefined)?.kind;
  return !isHarnessRowKind(kind);
}

/** The rows before the last two finished turns' starts, oldest first. */
export function settledTurnEnds(view: readonly CanonicalMessage[]): string[] {
  const starts: number[] = [];
  view.forEach((m, i) => { if (startsFinishedTurn(m)) starts.push(i); });
  return starts.slice(-2).filter((i) => i > 0).map((i) => view[i - 1].messageId);
}

/**
 * The settled rows this request names, oldest first.
 *
 * The first request of a message names both turn ends: it is the one request
 * whose history differs from the last one sent, so it is the one that has to
 * read at the earlier. Later requests read at the end of the request before
 * them and name only the newer, with the tool-round prune's boundary once a
 * batch has been taken (prune-tool-rounds.ts): a batch changes rows after the
 * turn end, and the boundary is where the next batch can read from.
 */
export function settledRows(view: readonly CanonicalMessage[], turnIdx: number, prunedThrough: string | undefined): string[] {
  const ends = settledTurnEnds(view);
  const named = turnIdx === 0 ? ends : ends.slice(-1);
  return prunedThrough && !named.includes(prunedThrough) ? [...named, prunedThrough] : named;
}
