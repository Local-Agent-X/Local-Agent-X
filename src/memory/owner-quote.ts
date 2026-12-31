/**
 * Which words of the user's a memory save rests on. The model names them in the
 * call (`quote`, or `quotes` beside facts[]), and the one check is whether they
 * are in a message the user typed: exact but for the differences listed at
 * comparable(), the marks a model puts round a quote (readings()), and whole words.
 * No likeness, no share of words, no word list.
 */

import type { TypedMessage } from "../session/typed-parts.js";
import { isWordEdge } from "./text-utils.js";

/** One quote of a save, and where it was found. */
export interface OwnerQuote {
  /** The saved text the quote was given for: the fact's own line, or the save's whole
   *  text. Never a position: blanks are dropped and items move before a save lands. */
  fact: string;
  /** The quote as the model gave it. The user's words, so it may hold whatever they
   *  typed, a password included: whoever stores or shows it masks it as they do the text. */
  quote: string;
  /**
   * `turn`: in the user's newest message. `earlier`: only in an earlier one of the
   * chat, which is where the message that opened a turn stands once the user has typed
   * another while it runs. `no`: in none, or nobody was typing (a worker's run, a
   * scheduled job's, a call over the MCP bridge).
   *
   * Neither says who wrote the message it was found in: `onRecord` does.
   *
   * Found is not backed. A one- or two-letter quote is in almost any message, and may
   * be a whole word in Chinese, so it is recorded as found like any other: nothing may
   * give a save the user's label on this alone, without comparing the quote to `fact`.
   */
  found: "turn" | "earlier" | "no";
  /**
   * The quote is in words on record as the user's own (sent-by.ts), so they typed or
   * said it. Absent: it was found, if at all, only in a message saved without a record,
   * which the app or somebody else may have written.
   */
  onRecord?: true;
  /**
   * The saved text, when it is the quote's words with other marks round them and is
   * itself found as the user's: "I live in Delhi." saved beside the quote "I live in
   * Delhi". Never when their words were a question the text ends with a full stop.
   */
  textFound?: string;
  /** All the user said around a quote found in their newest message, on record as
   *  theirs (saidAround). Absent when they were asking. Read through promotion-gate.ts saidAgainst only. */
  saidNow?: string;
}

/** Whether the user's record bears a quote out: it is in the message they typed or said
 *  this turn, or in an earlier one on record as theirs. */
export function isFoundQuote(q: OwnerQuote): boolean {
  return q.found === "turn" || q.onRecord === true;
}

/** Whether `text` is the user's own statement: it is one of the quotes found, word for
 *  word, or those words in other marks and found itself. A found quote beside another
 *  text is not. */
export function isOwnStatement(text: string, quotes: readonly OwnerQuote[] | undefined): boolean {
  return quotes?.some((q) => isFoundQuote(q) && (sameWords(q.quote, text) || q.textFound === text)) ?? false;
}

/** A quote found in the newest message, as it is kept beside `fact`: on one line
 *  and cut (stored-user-quote.ts). `heard`: speech-to-text heard it. */
export interface KeptQuote { fact: string; text: string; heard: boolean }

/** The `quote` argument of every tool that saves to memory. */
export const OWNER_QUOTE_PARAM = {
  type: "string",
  description: "The user's exact words this rests on; empty if none",
};

/** `remember`'s `quotes`, one for each item of facts[]. */
export const OWNER_QUOTES_PARAM = {
  type: "array",
  items: { type: "string" },
  description: "The quote for each of facts, same order; empty if none",
};

/**
 * `text` as quotes are compared: composed (NFC), curly quotation marks and
 * apostrophes straight, each run of whitespace one space, case folded. Folded by
 * lower case, with a word's last sigma (ς) as any other (σ): not full folding, so
 * "STRASSE" does not match "straße". Exact on purpose: İ is its own letter, not i,
 * and a character nobody sees (a zero-width space or joiner, U+FEFF) counts, so
 * whitespace here is Unicode's, which has none of them. Composed again last, because
 * lowering a letter can leave it in two parts (İ).
 *
 * For any two texts, stored ones too, so a mark counts here. What a model adds round a
 * quote is forgiven only where a quote is looked for in the user's words (quotedWords).
 */
function comparable(text: string): string {
  return text.normalize("NFC")
    .replace(/[\u2018-\u201B]/g, "'").replace(/[\u201C-\u201F]/g, '"')
    .replace(/\p{White_Space}+/gu, " ").replace(/^ | $/g, "").toLowerCase().replace(/ς/g, "σ").normalize("NFC");
}

/** The mark a sentence or a clause ends in. */
const ENDING = /[.!?;:,\s\u3002\uFF01\uFF1F\uFF0C\u3001]+$/;

/** Anything but punctuation, spaces and characters nobody sees. */
const SAYS_SOMETHING = /[^\p{P}\p{Sk}\p{Z}\p{Cc}\p{Cf}]/u;

/** Whether a quote says anything. Some models fill every argument, so a missing,
 *  empty or blank one, or one of only punctuation, is no quote, not a false one. */
export function isQuote(value: unknown): value is string {
  return typeof value === "string" && SAYS_SOMETHING.test(value);
}

/** Whether two texts are the same words, compared as quotes are. */
export function sameWords(a: string, b: string): boolean {
  return comparable(a) === comparable(b);
}

/** Whether `words` stand in `message` as whole words: "insured" is not in "uninsured". */
function standsIn(message: string, words: string): boolean {
  for (let at = message.indexOf(words); at !== -1; at = message.indexOf(words, at + 1)) {
    if (isWordEdge(message, at) && isWordEdge(message, at + words.length)) return true;
  }
  return false;
}

/** Whether a text is in one of `messages`, every mark of it counted. Each is searched by
 *  itself, so a text never matches across two. For a quote a model gives: quotedWords. */
export function quoteMatcher(messages: readonly string[]): (quote: string) => boolean {
  const said = messages.map(comparable);
  return (quote) => {
    const words = comparable(quote);
    return words !== "" && said.some((message) => standsIn(message, words));
  };
}

// The marks a model puts round a quote, by what Unicode says each is, so for every script.

/** Marks that say something, so never the model's to add: a question, in the message as
 *  well where Spanish and Armenian mark it ahead of its end, or an exclamation mark
 *  ("Tiger!" may be a password). */
const QUESTION = /[?\u037E\uFF1F\u061F\u2E2E\uFE56\uFE16\u2047-\u2049\u203D\u2E18\u1367\u1945\u2CFA\u2CFB\uA60F\uA6F7\u{11143}\u{1E95F}\u00BF\u055E\u2753\u2754]/u;
const EXCLAMATION = /[!\uFF01\uFE57\uFE15\u203C\u07F9\u1944\u{1E95E}]/u;
/** A mark that only ends or parts sentences, at the end of a text. Greek asks with ";". */
const PLAIN_END = /(?<!\p{Script=Greek}(?=;))[\p{Terminal_Punctuation}\u2026\u22EF]$/u;
const QUOTATION_MARK = /^[\p{Quotation_Mark}`]$/u;
/** Also an apostrophe, so the model's only as a pair: "the dogs'". */
const SINGLE_MARK = /^['\u2018-\u201B\uFF07]$/;
/** Dots standing for words left out. One full stop is not (".5"), nor any before a digit. */
const OPENING_DOTS = /^(?:\.{2,}|[\u2026\u22EF])(?![.\u2026\u22EF\p{N}])/u;

/** Whether a question mark of any script stands anywhere in `message`. */
const asks = (message: string): boolean => QUESTION.test(message) || (message.includes(";") && /\p{Script=Greek}/u.test(message));

/** `text` without the quotation marks round it, or the one a cut left on one side. After
 *  a digit a closing one may be a unit (6'2"). */
function withoutQuotationMarks(text: string): string {
  const [first, last] = [text[0] ?? "", text.length > 1 ? text[text.length - 1] : ""];
  const [opens, closes] = [first, last].map((mark) => QUOTATION_MARK.test(mark));
  if (opens && closes && SINGLE_MARK.test(first) === SINGLE_MARK.test(last)) return text.slice(1, -1);
  if (opens && !SINGLE_MARK.test(first)) return text.slice(1);
  return closes && !SINGLE_MARK.test(last) && !/\p{N}.$/u.test(text) ? text.slice(0, -1) : text;
}

/** How many marks round a quote are taken off, and of how long a quote: with more, it is
 *  not forgiven. */
const MAX_MARKS = 16;
const MAX_QUOTE = 2_000;

/** What is left of a quote as each mark a model may have put round it is taken off. */
function* readings(quote: string): Generator<string> {
  if (quote.length > MAX_QUOTE) return;
  let text = quote.trim();
  let exclaimed = false;
  for (let marks = 0; marks < MAX_MARKS; marks++) {
    const last = [...text.slice(-2)].at(-1) ?? "";
    let next: string;
    if (EXCLAMATION.test(last) ? exclaimed : !QUESTION.test(last) && PLAIN_END.test(text)) next = text.slice(0, -last.length);
    else if (text.startsWith("\u00A1") && EXCLAMATION.test(last)) [next, exclaimed] = [text.slice(1), true];
    else if (text.startsWith("\u00BF") && QUESTION.test(last)) next = text.slice(1);
    else if (OPENING_DOTS.test(text)) next = text.replace(OPENING_DOTS, "");
    else next = withoutQuotationMarks(text);
    if (next === text) return;
    text = next.trim();
    yield text;
  }
}

/** Whether two texts are the same words, whatever marks a model may have put round either. */
export function sameWordsInOtherMarks(a: string, b: string): boolean {
  const [bareA, bareB] = [a, b].map((text) => [...readings(text)].at(-1) ?? text);
  return isQuote(bareA) && sameWords(bareA, bareB);
}

/**
 * The part of a model's quote that is in what the user typed: all of it, or what is left
 * without the marks the model put round it. Undefined when its words are in none. An
 * added mark says that they said this and no more, so it is forgiven only where the words
 * left are a whole line of theirs, in a message that asks nothing: "I quit." is not in
 * "should I quit", "I never said I quit" or "I quit?".
 */
export function quotedWords(typed: { pieces: readonly string[]; messages: readonly TypedMessage[] }): (quote: string) => string | undefined {
  const verbatim = quoteMatcher(typed.pieces);
  let lines: Set<string> | undefined;
  return (quote) => {
    if (!isQuote(quote)) return undefined;
    if (verbatim(quote)) return quote;
    lines ??= new Set(typed.messages.flatMap(({ text, wholeLines }) => (asks(text) ? [] : wholeLines.map(comparable))));
    for (const text of readings(quote)) if (isQuote(text) && lines.has(comparable(text))) return text;
    return undefined;
  };
}

/**
 * The whole sentences of `pieces` that `words` stand in, with the line ending in a colon
 * they come under: a quote may be cut out of "don't …" or a list of what they do not
 * want. Every place it stands, so one that denies it is not missed. Undefined when it is
 * in none, or where they ask.
 */
export function saidAround(pieces: readonly string[], words: string): string | undefined {
  const sentencesOf = (text: string) => [...new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(text)].map(({ segment }) => segment);
  const wanted = comparable(words);
  if (wanted === "" || words.length > MAX_QUOTE) return undefined;
  const long = sentencesOf(words).length;
  const all = pieces.map(sentencesOf);
  for (const width of new Set([1, long, long + 1])) {
    const around = all.flatMap((sentences) => sentences.flatMap((_sentence, i) => {
      const text = sentences.slice(i, i + width).join("");
      if (!standsIn(comparable(text), wanted)) return [];
      return [`${sentences.slice(0, i).findLast((before) => /[:\uFF1A]\s*$/.test(before)) ?? ""}${text}`];
    }));
    if (around.length > 0) return around.some(asks) ? undefined : around.join("\n").trim();
  }
  return undefined;
}

/** Where `text` can be cut between two words. Only a dictionary says where a word ends
 *  in a script written without spaces. */
function cutsOf(text: string): (at: number) => boolean {
  const starts = new Set([...new Intl.Segmenter(undefined, { granularity: "word" }).segment(text)].map(({ index }) => index));
  return (at) => at === text.length || (starts.has(at) && isWordEdge(text, at));
}

/** What `after` says that `before` does not: the one stretch of whole words between
 *  how both begin and how both end, as quotes are compared, without the mark it ends
 *  in. "" when `after` only leaves something out. */
export function whatIsNew(before: string, after: string): string {
  const [from, to] = [before, after].map((text) => comparable(text).replace(ENDING, ""));
  const [cutsFrom, cutsTo] = [cutsOf(from), cutsOf(to)];
  const shorter = Math.min(from.length, to.length);
  let start = 0;
  while (start < shorter && from[start] === to[start]) start++;
  while (start > 0 && !(cutsFrom(start) && cutsTo(start))) start--;
  let end = 0;
  while (end < shorter - start && from[from.length - 1 - end] === to[to.length - 1 - end]) end++;
  while (end > 0 && !(cutsFrom(from.length - end) && cutsTo(to.length - end))) end--;
  return to.slice(start, to.length - end).trim().replace(ENDING, "");
}

/** The quotes of one fact split out of a save: its own when the facts were declared
 *  one by one; when one text was split, that text's, which cover every part of it. */
export function quotesOfSplitFact<Q extends { fact: string }>(quotes: readonly Q[], fact: string, declaredAtomic: boolean): Q[] {
  return declaredAtomic ? quotes.filter((q) => q.fact === fact) : quotes.map((q) => ({ ...q, fact }));
}
