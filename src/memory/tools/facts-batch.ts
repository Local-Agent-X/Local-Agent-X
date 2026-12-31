import type { MemoryIndex } from "../../memory/index.js";
import type { FactKind } from "../types.js";
import { displayContent } from "../utils.js";
import { MAX_FACTS_PER_CALL } from "../fact-split.js";
import { runMemoryGate, MemoryWriteBlocked } from "../write-safely.js";
import type { MemoryPromotionContext } from "../promotion-gate.js";

// Batched `remember` writer (split out of facts.ts).
//
// Every fact goes through the SAME canonical single-fact sink as a lone
// `remember` — per-fact runMemoryGate truth, rememberFact's contradiction
// auto-invalidation, dup detection, and index-failure reporting — using the
// per-fact capabilities derived from the one stamped parent
// (splitBatchPromotionContext in promotion-gate.ts). No multi-line text is
// ever assembled, so there is no bullet document for model-controlled
// content to smuggle extra rows into.

export interface BatchFactResult {
  fact: string;
  status: "saved" | "already" | "blocked" | "skipped";
  /** saved / already: "#id: content" (already: a current fact that said it);
   *  blocked: the gate's reason; skipped: why nothing landed. */
  detail: string;
  /** already: what the save added to that fact (addedTo). */
  added?: string;
  /** saved / already: what the save says of the fact that stands. */
  result?: Pick<ReturnType<MemoryIndex["rememberFact"]>, "fact" | "stays" | "ended">;
}

/** What a save that found its fact already there says it added to it. */
export function addedTo({ gained, fact }: { gained?: boolean; fact?: { userQuote?: string | null } }): string {
  if (!gained) return ", nothing added";
  return fact?.userQuote ? "; their words are now kept with it" : "; it is now protected as theirs";
}

export async function saveFactsBatch(
  memory: MemoryIndex,
  facts: string[],
  contexts: MemoryPromotionContext[],
  opts: { kind?: FactKind; confidence: number; sourceFileOf: (promotion: MemoryPromotionContext) => string; target: string; sourceMessageId?: string; by?: "agent" | "background" },
): Promise<BatchFactResult[]> {
  const optsFor = (promotion: MemoryPromotionContext) => ({
    kind: opts.kind, confidence: opts.confidence, sourceFile: opts.sourceFileOf(promotion), promotion, sourceMessageId: opts.sourceMessageId, by: opts.by,
  });
  await memory.askOwnerFirst(facts.slice(0, MAX_FACTS_PER_CALL).map((content, i) => ({ content, opts: optsFor(contexts[i]) })));
  return facts.map((fact, i) => {
    if (i >= MAX_FACTS_PER_CALL) {
      return {
        fact,
        status: "skipped" as const,
        detail: `not saved (over the ${MAX_FACTS_PER_CALL}-facts-per-call cap — save it in a follow-up call if it matters)`,
      };
    }
    try {
      const promotion = contexts[i];
      const gated = runMemoryGate({ content: fact, source: "tool", target: opts.target, promotion });
      const result = memory.rememberFact(gated, optsFor(promotion));
      if (!result.ok) {
        return { fact, status: "skipped" as const, detail: `not saved (${result.error ?? "unknown error"})` };
      }
      const f = result.fact!;
      if (result.alreadySaved) {
        return { fact, status: "already" as const, result, added: addedTo(result), detail: `#${f.id}: ${displayContent(f).slice(0, 80)}` };
      }
      const indexNote = result.indexFailed
        ? ` (keyword index failed: ${result.indexError ?? "facts_fts insert error"})`
        : "";
      return { fact, status: "saved" as const, result, detail: `#${f.id}: ${displayContent(f).slice(0, 80)}${indexNote}` };
    } catch (e) {
      if (e instanceof MemoryWriteBlocked) {
        return { fact, status: "blocked" as const, detail: e.reason };
      }
      throw e;
    }
  });
}

/** What a batched `remember` tells the model: how many landed, then each fact
 *  on its own line, so it never claims more than was saved. An error when
 *  none landed and none was already in memory. */
export function batchReport(results: BatchFactResult[], label: string): { content: string; isError: boolean } {
  const savedCount = results.filter((r) => r.status === "saved").length;
  const inMemory = savedCount + results.filter((r) => r.status === "already").length;
  const lines = results.map((r) =>
    r.status === "saved"
      ? `SAVED ${r.detail}`
      : r.status === "already"
        ? `ALREADY SAVED${r.added}: ${r.detail}`
      : r.status === "blocked"
        ? `BLOCKED (${r.detail}): ${r.fact.slice(0, 80)}`
        : `NOT SAVED (${r.detail}): ${r.fact.slice(0, 80)}`,
  );
  return { content: `Remembered ${savedCount}/${results.length} facts [${label}]:\n` + lines.join("\n"), isError: inMemory === 0 };
}
