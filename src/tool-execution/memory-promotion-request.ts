/**
 * What a memory tool's call asks to save (memory/promotion-gate.ts), with the
 * verdict on each quote it gives: are those the owner's words, and what of it is
 * kept beside the fact (memory/stored-user-quote.ts); and which rules for how to treat
 * them it holds in wording they typed (memory/conduct-rule.ts). Only recorded here: the
 * label is decided by it in memory/promotion-gate.ts asJudged, the protection in
 * memory/tools/facts.ts, and what a card shows without it.
 */
import { conductRuleIn, typedRulesIn } from "../memory/conduct-rule.js";
import { normalizeFactLine } from "../memory/fact-split.js";
import { isQuote, quotedWords, quoteMatcher, saidAround, sameWords, sameWordsInOtherMarks, type OwnerQuote } from "../memory/owner-quote.js";
import { describeMemoryPromotionRequest, rememberRequestOf, type MemoryPromotionRequest } from "../memory/promotion-gate.js";
import { quotesToKeep } from "../memory/stored-user-quote.js";
import { turnWasHeard } from "../session/turn-starter.js";
import type { ToolCallContext } from "./context.js";
import { ownerTypedSpans } from "./unnamed-delete-gate.js";

type Given = Pick<OwnerQuote, "fact" | "quote">;

/**
 * Each quote with the text it was given for. `quote` goes with `content`, and
 * quotes[i] with facts[i] as the model sent them: rememberRequestOf drops blank
 * items and puts content first, so a place in the saved list says nothing. An
 * item without a quote at its place has none.
 */
function quotesGiven(toolName: string, args: Record<string, unknown>, saved: string): Given[] {
  const listed = toolName === "remember" && rememberRequestOf(args).declared;
  const quotes = Array.isArray(args.quotes) ? args.quotes : [];
  const pairs: Array<[string, unknown]> = listed
    ? [
      [normalizeFactLine(String(args.content || "")), args.quote],
      ...(args.facts as unknown[]).map((fact, i): [string, unknown] => [typeof fact === "string" ? normalizeFactLine(fact) : "", quotes[i]]),
    ]
    : [[saved, args.quote]];
  return pairs.flatMap(([fact, quote]) => (fact && isQuote(quote) ? [{ fact, quote }] : []));
}

export function memoryPromotionRequestOf(ctx: ToolCallContext): MemoryPromotionRequest | null {
  const request = describeMemoryPromotionRequest(ctx.tc.name, ctx.args, ctx.sessionId || "default");
  const given = request ? quotesGiven(ctx.tc.name, ctx.args, request.content) : [];
  const holdsRule = !!request && conductRuleIn(request.content) !== undefined;
  if (!request || (given.length === 0 && !holdsRule)) return request;
  const typed = ownerTypedSpans(ctx);
  const [inTurn, inChat] = [quotedWords(typed.turn), quotedWords(typed.chat)];
  const onRecord = typed.onRecord === typed.chat ? inChat : quotedWords(typed.onRecord);
  const turnOnRecord = typed.turn.pieces.filter((piece) => typed.onRecord.pieces.includes(piece));
  const saidNow = (words: string | undefined) => (words === undefined ? undefined : saidAround(turnOnRecord, words));
  const quotes = given.map(({ fact, quote }): OwnerQuote => ({
    fact, quote, found: inTurn(quote) ? "turn" : inChat(quote) ? "earlier" : "no", ...(onRecord(quote) ? { onRecord: true as const } : {}),
    ...(!sameWords(quote, fact) && sameWordsInOtherMarks(quote, fact) && (inTurn(fact) ?? onRecord(fact)) !== undefined ? { textFound: fact } : {}),
    ...(saidNow(inTurn(quote)) === undefined ? {} : { saidNow: saidNow(inTurn(quote)) }),
  }));
  const typedRules = holdsRule ? { typedRules: typedRulesIn(request.content, quoteMatcher([...typed.turn.pieces, ...typed.onRecord.pieces])) } : {};
  if (given.length === 0) return { ...request, ...typedRules };
  // The target names the fact a correction replaces.
  const saved = `${request.target}\n${request.content}`;
  return { ...request, ...typedRules, quotes, keptQuotes: quotesToKeep(quotes, { saved, message: typed.turn.pieces, heard: turnWasHeard(ctx.sessionId), wordsOf: inTurn }) };
}

/** The request as its approval card carries it: what will be saved, not the quotes. */
export function promotionCardArgs(request: MemoryPromotionRequest): Record<string, unknown> {
  const { quotes: _quotes, keptQuotes: _kept, typedRules: _rules, ...shown } = request;
  return shown;
}
