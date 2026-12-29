/**
 * Which words of the user's a memory save rests on. The model names them in the
 * call (`quote`, or `quotes` beside facts[]), and the one check is whether they
 * are in a message the user typed: exact but for the differences listed at
 * comparable(), and whole words. No likeness, no share of words, no word list.
 */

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
}

/** Whether the user's record bears a quote out: it is in the message they typed or said
 *  this turn, or in an earlier one on record as theirs. */
export function isFoundQuote(q: OwnerQuote): boolean {
  return q.found === "turn" || q.onRecord === true;
}

/** Whether `text` is the user's own statement: it is one of the quotes found, word for
 *  word as quotes are compared. A found quote beside another text is not. */
export function isOwnStatement(text: string, quotes: readonly OwnerQuote[] | undefined): boolean {
  return quotes?.some((q) => isFoundQuote(q) && sameWords(q.quote, text)) ?? false;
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
 * The one place a difference is forgiven: what a model adds round a quote (a full stop,
 * quotation marks, dots) would be too, and is not, by the owner's list.
 */
function comparable(text: string): string {
  return text.normalize("NFC")
    .replace(/[\u2018-\u201B]/g, "'").replace(/[\u201C-\u201F]/g, '"')
    .replace(/\p{White_Space}+/gu, " ").replace(/^ | $/g, "").toLowerCase().replace(/ς/g, "σ").normalize("NFC");
}

/** The mark a sentence or a clause ends in. */
const ENDING = /[.!?;:,\s\u3002\uFF01\uFF1F\uFF0C\u3001]+$/;

/** Whether a quote says anything. Some models fill every argument, so a missing,
 *  empty or blank one is no quote, not a false one. */
export function isQuote(value: unknown): value is string {
  return typeof value === "string" && comparable(value) !== "";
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

/** Whether a quote is in one of `messages`. Each is searched by itself, so a quote
 *  never matches across two. */
export function quoteMatcher(messages: readonly string[]): (quote: string) => boolean {
  const said = messages.map(comparable);
  return (quote) => {
    const words = comparable(quote);
    return words !== "" && said.some((message) => standsIn(message, words));
  };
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
