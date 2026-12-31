// The summary an op's view is PINNED to, once its head has been summarized.
//
// Why this exists: the turn loop never persists the compacted view — every
// turn rebuilds the message array from readOpMessages and re-runs
// compactHistory. Whether the head is summarized therefore cannot be a
// question each round answers afresh from that round's size reading: the
// readings differ in quality from one round to the next (a provider's real
// count after an unshaped round, a characters estimate after a shaped one, and
// the estimate reads a code-heavy view about 30% low). A worker summarized at
// 401k real tokens, and on the next round the estimate of the same history
// said 282k, "under the line", so the summary was dropped and the whole
// history sent again: 393k tokens written to cache, then four more rounds of
// 260-350k each (2026-12-24).
//
// So the summary is state, not a per-round decision. Once made it is folded in
// front of the view on every later round — the same bytes, in front of a tail
// that only grows — until the SUMMARIZED view itself fills to "Compact at"
// (compactHistory then summarizes again, from this summary and the rows since)
// or the provider refuses the view as too large (a forced pass drops the pin).
//
// The pin is verified against the rows it covers before every use, by id: the
// rows of an op are append-only, so the same ids in the same order are the
// same head. Their content is not part of the check, because the view's other
// passes rewrite old rows in place (a stubbed tool result, a superseded
// screenshot) without changing what the summary says about them.
//
// In memory only: a restart forgets it, and the next round over the line
// summarizes once more.

import type { CanonicalMessage } from "../contract-types.js";
import type { SummaryBlock } from "./summary-row.js";

// Bounded like the compaction breaker in compact-history.ts: evict the
// oldest-touched op when full. Mechanics, not policy.
const MAX_TRACKED_OPS = 500;

interface Entry {
  /** Number of leading rows the summary covers. */
  covered: number;
  /** Order-sensitive hash of those rows' ids, so a stale or foreign head is never reused. */
  prefixHash: string;
  /** The summarizer's text, which the next summary starts from. */
  summary: string;
  /** What the view shows in place of the covered rows, made once. */
  block: SummaryBlock;
  touchedAt: number;
}

export interface PinnedSummary {
  covered: number;
  summary: string;
  block: SummaryBlock;
  /** Names this pin among every pin the op has had: part of the view's shape
   *  (compact-history.ts viewShape). */
  key: string;
}

const cache = new Map<string, Entry>();

function fnv1a(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Order-sensitive rolling hash over the first `count` rows' ids. */
export function hashHead(messages: CanonicalMessage[], count: number): string {
  let acc = 0x811c9dc5;
  for (let i = 0; i < count; i++) acc = fnv1a(`${acc.toString(36)}|${messages[i].messageId}:${messages[i].role}`);
  return `${acc.toString(36)}:${count}`;
}

/**
 * The summary this op's view is pinned to, or null when it has none: nothing
 * was summarized yet, the pin was dropped, or the rows it covered are no
 * longer the head of `messages`. At least one row must remain after it.
 */
export function pinnedSummary(opId: string, messages: CanonicalMessage[]): PinnedSummary | null {
  const entry = cache.get(opId);
  if (!entry) return null;
  if (entry.covered <= 0 || entry.covered >= messages.length) return null;
  if (hashHead(messages, entry.covered) !== entry.prefixHash) return null;
  entry.touchedAt = Date.now();
  return { covered: entry.covered, summary: entry.summary, block: entry.block, key: entry.prefixHash };
}

/** Pin the op's view to a summary just made of its first `covered` rows. */
export function pinSummary(
  opId: string,
  messages: CanonicalMessage[],
  covered: number,
  summary: string,
  block: SummaryBlock,
): void {
  if (!cache.has(opId) && cache.size >= MAX_TRACKED_OPS) {
    let oldestKey: string | undefined;
    let oldestAt = Infinity;
    for (const [key, e] of cache) {
      if (e.touchedAt < oldestAt) { oldestAt = e.touchedAt; oldestKey = key; }
    }
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(opId, { covered, prefixHash: hashHead(messages, covered), summary, block, touchedAt: Date.now() });
}

/** What the op's prompt opened on: the chat's own summary of its earlier
 *  messages (create-op.ts). It stays in the prompt for the whole op. */
const openings = new Map<string, string>();

export function noteOpeningSummary(opId: string, systemHistory: string): void {
  if (!systemHistory.trim()) return;
  openings.set(opId, systemHistory);
  if (openings.size > MAX_TRACKED_OPS) openings.delete(openings.keys().next().value as string);
}

/** The summaries the op's model has in view, newest first. */
export function summariesInView(opId: string): string[] {
  return [cache.get(opId)?.summary, openings.get(opId)].filter((text) => text !== undefined);
}

/** Drop one op's pin, or every pin (tests). The only production caller is
 *  compact-history.ts's FORCED pass (the provider refused the pinned view as
 *  too large, so the retry must not rebuild it); there is no op-terminal
 *  caller, so a finished op's entry lives until the MAX_TRACKED_OPS LRU evicts
 *  it. */
export function clearSummaryCache(opId?: string): void {
  if (opId === undefined) { cache.clear(); openings.clear(); }
  else cache.delete(opId);
}
