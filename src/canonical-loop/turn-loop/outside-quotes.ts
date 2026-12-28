/**
 * An agent's text with what it quotes blanked out, for the checks that read its
 * closing words as its own (named-next-step.ts, dead-end-close.ts,
 * p1-followup-detector.ts). The harness asks an agent that leaves something
 * undone at the user's word to quote that word, and the user's word is often
 * "I will check it myself": read as the agent's promise, the honest answer was
 * sent back with "do it now".
 *
 * Quoted is what stands between a pair of quotation marks, and a Markdown block
 * quote's line unless it is a callout's ("> [!NOTE]"), which is the agent's own
 * note. A quotation holds at most MAX_QUOTE characters and ends, as none, at an
 * empty line, a list item or a fence. A mark with no partner blanks nothing, so
 * a promise after a stray one is still seen. A mark the text talks about is no
 * quotation mark: one in code, or beside a single quote, a slash or a
 * backslash. Single quotes are not read: they are apostrophes far more often.
 *
 * Accepted: an agent's own promise is missed when it stands in quotation marks,
 * or between two stray marks that happen to pair (a menu arrow », say).
 *
 * The blank has the quote's length, so a place found in the result is the same
 * place in the text.
 */
import { maskCodeSpans } from "../adapters/tool-call-text-syntaxes.js";

const MAX_QUOTE = 2_000;

/** Neither a letter nor a space, so no phrase is read across the gap. */
const BLANK = "\u00B7";

const MARKS = "\"“”„«»「」『』";
const TALKED_ABOUT = new RegExp(String.raw`(?<=['/\\])[${MARKS}]|[${MARKS}](?=['/\\])`, "g");
const FENCE_LINE = /^[ \t]*```/gm;
const CALLOUT = /^[ \t]*>[ \t]*\[![A-Za-z]+\][^\n]*(?:\n[ \t]*>[^\n]*)*/gm;

/** A quotation's text: none of the marks `not`, no line that ends it. */
const inside = (not: string): string =>
  String.raw`(?:(?!\n[ \t]*(?:\r?\n|[-*+][ \t]|\d{1,9}[.)][ \t]|${"```"}))[^${not}]){0,${MAX_QUOTE}}`;

/** One mark that opens and closes: the opening one has no letter or digit of a
 *  spaced script before it (6" is inches) and no space after it. */
const sameMark = (mark: string): string =>
  String.raw`(?<![\p{Script=Latin}\p{Script=Cyrillic}\p{N}])${mark}(?!\s)${inside(mark)}(?<!\s)${mark}(?![\p{Script=Latin}\p{Script=Cyrillic}\p{N}])`;

const QUOTED = new RegExp([
  String.raw`^[ \t]*>[^\n]*`,
  sameMark('"'),
  sameMark("”"),
  `“${inside("“”")}”`,
  `„${inside("„“”")}[“”]`,
  `«${inside("«»")}»`,
  `»${inside("«»")}«`,
  `「${inside("「」")}」`,
  `『${inside("『』")}』`,
].join("|"), "gmu");

/** The text with only the marks left that can open or close a quotation: same
 *  length, code blanked but for the fences that end one. */
function quotingMarksOf(text: string): string {
  let marks = maskCodeSpans(text);
  if (marks !== text) {
    const kept: string[] = [];
    let last = 0;
    for (const fence of text.matchAll(FENCE_LINE)) {
      kept.push(marks.slice(last, fence.index), fence[0]);
      last = fence.index + fence[0].length;
    }
    marks = kept.join("") + marks.slice(last);
  }
  return marks
    .replace(TALKED_ABOUT, BLANK)
    .replace(CALLOUT, (note) => note.replace(/^([ \t]*)>/gm, `$1${BLANK}`));
}

export function outsideQuotes(text: string): string {
  let own = "";
  let last = 0;
  for (const quote of quotingMarksOf(text).matchAll(QUOTED)) {
    own += text.slice(last, quote.index) + BLANK.repeat(quote[0].length);
    last = quote.index + quote[0].length;
  }
  return own + text.slice(last);
}
