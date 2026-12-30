/**
 * How much of a row of the model's view is recalled memory. A recall row says
 * so with its mark (harness-rows.ts), and the view folds rows together
 * (build-input.ts, summary-row.ts), which leaves the text and not the mark. So
 * the folded row keeps the amount, for the reading of what a chat's context is
 * spent on (round-spend.ts). No adapter sends the field.
 */
import { estimateTokens } from "../../context-manager/token-estimation.js";
import { extractText } from "./content-extract.js";

/** Estimated tokens of recalled memory in one row's content. */
export function recallTokensIn(content: unknown): number {
  const { recallTokens, kind } = (content ?? {}) as { recallTokens?: unknown; kind?: unknown };
  if (typeof recallTokens === "number") return recallTokens;
  return kind === "recall" ? estimateTokens(extractText(content)) : 0;
}

/** The field a row folded together from these contents carries. */
export function recallMark(...contents: unknown[]): { recallTokens?: number } {
  const recallTokens = contents.reduce<number>((n, content) => n + recallTokensIn(content), 0);
  return recallTokens > 0 ? { recallTokens } : {};
}
