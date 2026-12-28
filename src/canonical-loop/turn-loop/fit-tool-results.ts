/**
 * Tool results cut down until the view fits, when dropping older history is
 * not enough.
 *
 * Summarizing takes rows from the head. A step that ran twelve calls at once
 * can be larger than the whole window by itself, and then no summary saves it:
 * the retry is refused again and the op ends with its work half done. So a view
 * that must shrink has its largest tool results cut to one common length,
 * smaller ones left whole, each cut one saying so and how to see the rest.
 *
 * The cut is kept per op, by row, and only ever tightens. Every later view is
 * rebuilt from the rows as stored, so without that the same results would come
 * back whole and be refused again on the next step. Like the rest of the turn
 * loop's compaction it reshapes only the view, never op_messages. In memory
 * only: after a restart an over-window view is refused once and cut again.
 */
import type { CanonicalMessage } from "../contract-types.js";
import { estimateTokens } from "../../context-manager/token-estimation.js";
import { closeUnterminatedExternalBlocks } from "../../sanitize.js";
import { extractToolResultText } from "./content-extract.js";

const MAX_TRACKED_OPS = 500;
/** No result is cut below this, so the model still sees what it was. */
const MIN_KEPT_CHARS = 1_500;

/** opId → messageId → characters of that row's result left in the view. */
const cuts = new Map<string, Map<string, number>>();

function cutRow(m: CanonicalMessage, keep: number): CanonicalMessage {
  const full = extractToolResultText(m.content);
  if (full.length <= keep) return m;
  const { text: _text, result: _result, ...rest } = (m.content && typeof m.content === "object" ? m.content : {}) as Record<string, unknown>;
  const result = closeUnterminatedExternalBlocks(
    `${full.slice(0, keep)}\n\n[... cut to fit the context window: the first ${keep} of ${full.length} characters are shown. `
    + "To see the rest, run this call again on its own, or ask for a smaller part.]",
  );
  return { ...m, content: { ...rest, result } };
}

/** The rows with this op's cuts applied; the same array when it has none. */
export function withResultCuts(messages: CanonicalMessage[], opId: string | undefined): CanonicalMessage[] {
  const kept = opId ? cuts.get(opId) : undefined;
  if (!kept) return messages;
  return messages.map((m) => {
    const keep = m.role === "tool_result" ? kept.get(m.messageId) : undefined;
    return keep === undefined ? m : cutRow(m, keep);
  });
}

/** Names an op's cuts in its view's shape (compact-history.ts); "" for none. */
export function resultCutsKey(opId: string | undefined): string {
  const kept = opId ? cuts.get(opId) : undefined;
  if (!kept) return "";
  let chars = 0;
  for (const keep of kept.values()) chars += keep;
  return `${kept.size}:${chars}`;
}

/** The longest common length, in tokens, that brings the results to `budget`. */
function commonLength(sizes: number[], budget: number): number {
  const ascending = [...sizes].sort((a, b) => a - b);
  let left = Math.max(0, budget);
  for (let i = 0; i < ascending.length; i++) {
    const share = left / (ascending.length - i);
    if (ascending[i] > share) return share;
    left -= ascending[i];
  }
  return Infinity;
}

/**
 * Cut the view's tool results so it costs at most `budgetTokens`, by the same
 * estimate `viewTokens` was made with. The same array when it already does, or
 * when no result is left to cut. `stored` holds the rows as they were before
 * any cut, so a result cut again still says how long it really is.
 */
export function cutResultsToFit(view: CanonicalMessage[], viewTokens: number, budgetTokens: number, opId: string | undefined, stored: CanonicalMessage[] = view): CanonicalMessage[] {
  if (viewTokens <= budgetTokens) return view;
  const sizes = view.map((m) => (m.role === "tool_result" ? estimateTokens(extractToolResultText(m.content)) : 0));
  const results = sizes.filter((n) => n > 0);
  const resultTokens = results.reduce((sum, n) => sum + n, 0);
  const share = commonLength(results, budgetTokens - (viewTokens - resultTokens));
  if (share === Infinity) return view;
  const whole = new Map(stored.map((m) => [m.messageId, m]));
  const kept = new Map(opId ? cuts.get(opId) : undefined);
  let changed = false;
  const out = view.map((m, i) => {
    if (sizes[i] <= share) return m;
    const chars = extractToolResultText(m.content).length;
    const keep = Math.max(MIN_KEPT_CHARS, Math.floor((chars * share) / sizes[i]));
    if (keep >= chars) return m;
    changed = true;
    kept.set(m.messageId, Math.min(keep, kept.get(m.messageId) ?? keep));
    return cutRow(whole.get(m.messageId) ?? m, keep);
  });
  if (!changed) return view;
  if (opId) {
    cuts.delete(opId);
    cuts.set(opId, kept);
    if (cuts.size > MAX_TRACKED_OPS) cuts.delete(cuts.keys().next().value as string);
  }
  return out;
}

/** Test-only: forget every op's cuts. */
export function _resetResultCuts(): void {
  cuts.clear();
}
