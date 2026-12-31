/**
 * What a memory tool's call asks to save (memory/promotion-gate.ts), with the
 * verdict on each quote it gives: are those the owner's words, and what of it is
 * kept beside the fact (memory/stored-user-quote.ts); and which rules for how to treat
 * them it holds in wording they typed (memory/conduct-rule.ts). Only recorded here: the
 * label is decided by it in memory/promotion-gate.ts asJudged, the protection in
 * memory/tools/facts.ts, and what a card shows without it.
 */
import { join } from "node:path";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { isMidTurnMessageRow, isUserMessageRow } from "../canonical-loop/public/message-ids.js";
import { readOpMessages } from "../canonical-loop/public/op-facts.js";
import { getLaxDir } from "../lax-data-dir.js";
import { conductRuleIn, typedRulesIn } from "../memory/conduct-rule.js";
import { normalizeFactLine } from "../memory/fact-split.js";
import { isQuote, quotedWords, quoteMatcher, sameWords, sameWordsInOtherMarks, type OwnerQuote } from "../memory/owner-quote.js";
import { describeMemoryPromotionRequest, rememberRequestOf, type MemoryPromotionRequest } from "../memory/promotion-gate.js";
import { userNameIn } from "../memory/profile-text.js";
import { quotesToKeep } from "../memory/stored-user-quote.js";
import type { EarlierMessage } from "../classifiers/owner-now-says.js";
import { isAppWritten, isHarnessRow } from "../harness-rows.js";
import { sentByOf } from "../sent-by.js";
import { outsidePastes, wordsIn } from "../session/typed-parts.js";
import { answeredOwnerMessage, newestOwnerMessage, ownerMessageAt, turnStarterOf, turnWasHeard, typedMidTurnOf } from "../session/turn-starter.js";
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

/** Whether `typed`, the user's words, is all the newest message holds: the page, the app or
 *  an attachment may add to it, and so may a row that came after it. */
function isWholeMessage(ctx: ToolCallContext, typed: string): boolean {
  const newest = (ctx.priorMessages ?? []).findLast((row) => row.role === "user" && !isHarnessRow(row))?.content;
  const midTurn = typedMidTurnOf(ctx.operationId).at(-1)?.text;
  // Files sent with a message typed mid-turn are named after it, on its row only.
  const addedTo = typeof newest === "string" && newest.trim() !== typed && newest.trimStart().startsWith(typed);
  const whole = midTurn ?? newest;
  return typeof whole === "string" && whole.trim() === typed && !addedTo;
}

/** How much of what stood before a message helps to read it: "yes, that one again". */
const EARLIER_MESSAGES = 4;
const EARLIER_CHARS = 600;

/** What of `row` its record shows the user typed, without what they pasted, or the agent's
 *  own reply; undefined for anything else, which goes to no model as theirs. */
function writtenIn(row: ChatCompletionMessageParam): EarlierMessage | undefined {
  if (isHarnessRow(row) || typeof row.content !== "string") return undefined;
  if (row.role === "assistant") return isAppWritten(row) ? undefined : { from: "assistant", text: row.content.trim() };
  const by = sentByOf(row);
  if (by?.who !== "owner" || by.unproven) return undefined;
  return { from: "user", text: (by.parts ?? [row.content]).flatMap((part) => outsidePastes(wordsIn(part))).join("\n").trim() };
}

/** The last few messages before the newest one, as their writers wrote them. Never proof of
 *  anything (memory/owner-judged.ts): the agent's words since the message are not among them. */
function earlierThan(rows: NonNullable<ToolCallContext["priorMessages"]>, message: string): EarlierMessage[] {
  const at = rows.findLastIndex((row) => row.role === "user" && !isHarnessRow(row) && typeof row.content === "string" && row.content.trim() === message);
  return rows.slice(0, at === -1 ? rows.length : at).flatMap((row): EarlierMessage[] => {
    const written = writtenIn(row);
    return written?.text ? [{ ...written, text: written.text.slice(-EARLIER_CHARS) }] : [];
  }).slice(-EARLIER_MESSAGES);
}

/** When the user's message this call's turn answers arrived. A turn taken up again after a
 *  restart is not among this run's: its message has the time its row was written with, as the
 *  turn began. One typed while it ran has only the time it was read, and so none here; nor
 *  does a message of anybody else's. */
function arrivalOf(ctx: ToolCallContext): number | undefined {
  const starter = turnStarterOf(ctx.sessionId);
  if (starter && starter.who !== "owner" && typedMidTurnOf(ctx.operationId).length === 0) return undefined;
  const number = answeredOwnerMessage(ctx.sessionId, ctx.operationId);
  if (number > 0 || !ctx.operationId) return ownerMessageAt(number);
  try {
    const row = readOpMessages(ctx.operationId).findLast(({ messageId }) => isUserMessageRow(messageId) || isMidTurnMessageRow(messageId));
    const at = row && isUserMessageRow(row.messageId) && row.sentBy?.who === "owner" ? Date.parse(row.createdAt) : NaN;
    return Number.isNaN(at) ? undefined : at;
  } catch { return undefined; }
}

/** The newest message, when the user wrote all of it and it is on record as theirs:
 *  one with a paste or the page's own text in it may go on in what is not. */
function newestOf(ctx: ToolCallContext, { turn, onRecord }: ReturnType<typeof ownerTypedSpans>): Pick<MemoryPromotionRequest, "newest"> {
  const [message, piece] = [turn.messages[0]?.text.trim(), turn.pieces[0]?.trim()];
  const whole = turn.messages.length === 1 && turn.pieces.length === 1 && message === piece;
  if (!message || !whole || !isWholeMessage(ctx, message) || onRecord.messages.at(-1)?.text.trim() !== message) return {};
  const number = answeredOwnerMessage(ctx.sessionId, ctx.operationId);
  return { newest: {
    message, name: userNameIn(join(getLaxDir(), "memory")), earlier: earlierThan(ctx.priorMessages ?? [], message), chat: ctx.sessionId, at: arrivalOf(ctx),
    isNewest: () => newestOwnerMessage() === number,
  } };
}

export function memoryPromotionRequestOf(ctx: ToolCallContext): MemoryPromotionRequest | null {
  const described = describeMemoryPromotionRequest(ctx.tc.name, ctx.args, ctx.sessionId || "default");
  const request = described && { ...described, arrivedAt: arrivalOf(ctx) };
  const given = request ? quotesGiven(ctx.tc.name, ctx.args, request.content) : [];
  const holdsRule = !!request && conductRuleIn(request.content) !== undefined;
  if (!request || (given.length === 0 && !holdsRule)) return request;
  const typed = ownerTypedSpans(ctx);
  const [inTurn, inChat] = [quotedWords(typed.turn), quotedWords(typed.chat)];
  const onRecord = typed.onRecord === typed.chat ? inChat : quotedWords(typed.onRecord);
  const quotes = given.map(({ fact, quote }): OwnerQuote => ({
    fact, quote, found: inTurn(quote) ? "turn" : inChat(quote) ? "earlier" : "no", ...(onRecord(quote) ? { onRecord: true as const } : {}),
    ...(!sameWords(quote, fact) && sameWordsInOtherMarks(quote, fact) && (inTurn(fact) ?? onRecord(fact)) !== undefined ? { textFound: fact } : {}),
  }));
  const typedRules = holdsRule ? { typedRules: typedRulesIn(request.content, quoteMatcher([...typed.turn.pieces, ...typed.onRecord.pieces])) } : {};
  if (given.length === 0) return { ...request, ...typedRules };
  // The target names the fact a correction replaces.
  const saved = `${request.target}\n${request.content}`;
  // Only a save that quotes the newest message may prove anything by it (owner-proof.ts).
  const newest = quotes.some(({ found }) => found === "turn") ? newestOf(ctx, typed) : {};
  return { ...request, ...typedRules, ...newest, quotes, keptQuotes: quotesToKeep(quotes, { saved, message: typed.turn.pieces, heard: turnWasHeard(ctx.sessionId), wordsOf: inTurn }) };
}

/** The request as its approval card carries it: what will be saved, not the quotes. */
export function promotionCardArgs(request: MemoryPromotionRequest): Record<string, unknown> {
  const { quotes: _quotes, keptQuotes: _kept, typedRules: _rules, newest: _newest, arrivedAt: _arrivedAt, ...shown } = request;
  return shown;
}
