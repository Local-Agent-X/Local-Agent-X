// An op's next head summary, written ahead of "Compact at" beside the op's own
// model calls (context-manager/prepared-summary.ts says why and on which
// providers). compact-history.ts starts it once the view is past the prepare
// size and takes it when the line is reached; until then the view is untouched.
//
// It is checked against the op before it is used, as the pin it will become is
// (compact-summary-cache.ts): made from the summary the op is pinned to now,
// of rows that are still the head, by id.
//
// A summary that does not come back is one failed attempt on the op's breaker,
// counted here and nowhere else, whether or not a round was waiting for it.

import type { CanonicalMessage } from "../contract-types.js";
import { PreparedSummaries, type PreparedSummary } from "../../context-manager/prepared-summary.js";
import { hashHead, type PinnedSummary } from "./compact-summary-cache.js";
import { recordBreakerFailure } from "./compact-breaker.js";

interface HeadCut {
  /** Leading rows the summary covers. */
  covered: number;
  prefixHash: string;
  /** The pin it was made from, null when the op had none. */
  from: string | null;
}

const ahead = new PreparedSummaries<HeadCut>();

/** The op's head summary, finished or being written, when it still fits the
 *  op: at least one row must remain after what it covers. */
export function headSummaryAhead(opId: string, rows: CanonicalMessage[], pin: PinnedSummary | null): PreparedSummary<HeadCut> | null {
  const entry = ahead.get(opId);
  if (!entry) return null;
  const { covered, prefixHash, from } = entry.cut;
  if (from !== (pin?.key ?? null) || covered >= rows.length) return null;
  return hashHead(rows, covered) === prefixHash ? entry : null;
}

/** Start the summary of the op's first `covered` rows. */
export function startHeadSummary(
  opId: string,
  rows: CanonicalMessage[],
  pin: PinnedSummary | null,
  covered: number,
  write: (signal: AbortSignal) => Promise<string | null>,
): void {
  ahead.start(opId, { covered, prefixHash: hashHead(rows, covered), from: pin?.key ?? null }, write, {
    onFailed: () => recordBreakerFailure(opId),
  });
}

/** Forget the op's: it was used, or the provider refused the view it was made for. */
export function dropHeadSummary(opId: string): void {
  ahead.drop(opId);
}
