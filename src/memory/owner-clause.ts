/**
 * What code can see of a message a model judged to say a statement in loose words
 * (owner-judged.ts). A model may be wrong, so its yes counts only where the message also
 * looks like one here. Two bars:
 *
 * - High, for all that ends, retires or drops something the user said, a "never" above
 *   all: one clause of the message IS the statement, by the exact proof's own reading
 *   (owner-statement.ts), with a few openings and closings more ("from today", "you can",
 *   "again"). So "please don't …", "as if I'd ever want you to …" and "should I ask you to …"
 *   are none, without a list of such words. And the rest of the message holds no
 *   question, no word of DOUBT, and in each part a word that shows it to be English.
 * - Low, only for which of two of the user's own statements is the newest: tea, then
 *   coffee, then "back to tea". Neither is lost, whichever is. The clause may then be
 *   made of nothing but the statement's words and those of RETURNING, and has to name what
 *   sets the statement apart (`apart`: "tea"). "My wife went back to tea" holds "wife".
 *
 * At both, any mark but those of plain writing means no: a quotation mark, a backtick, a
 * colon, a slash (so a link), a bracket, "...", a sign. So does a question mark, but for the
 * low bar's "can you update that?".
 *
 * These are English word lists. The lists of what a clause may be made of miss to the safe
 * side: any word, name or language they lack is not proven, and both statements stay for the
 * user to settle ("tea has won me over again"; "greet me in Spanish, today is the day").
 * DOUBT is the other way round. What it lacks in the REST of a message passes here, and
 * then the model's answer alone stands between it and the end of a rule: "Greet me in
 * Spanish, my wife's idea of a prank".
 */
import { comparable, isQuote, quoteMatcher } from "./owner-quote.js";
import { CUT, LONGEST, phrases, saysOnly, SET_OFF_AFTER, SET_OFF_BEFORE, withUser, wordsOf, type AlsoForgiven } from "./owner-statement.js";

const STARTING = ["from today on", "from today", "starting today", "starting now"];
/** Only round a rule whose words the user is on record with, for or against. */
const ROUND_A_RULE: AlsoForgiven = { before: phrases(...STARTING, "you can now", "you can", "you may"), after: phrases(...STARTING, "again", "now") };
const NO_MORE: AlsoForgiven = { before: phrases(...STARTING), after: [] };
/** Says nothing by itself, between two marks. */
const FILLER = new Set([...SET_OFF_BEFORE, ...SET_OFF_AFTER, ...phrases("yes", "yeah", "sure", ...STARTING)].map((words) => words.join(" ")));

/** Beside the statement's own words, all that a clause of going back to it may hold. */
const RETURNING = new Set(("i me am have went gone switched changed moved returned back to on for the it is again now today "
  + "actually ok okay please hi hello hey yes yeah so prefer like love drink use").split(" "));
/** A clause that opens with one of these asks. */
const ASKS_FIRST = new Set(["am", "have", "is", "do"]);

/** In the rest of a message, a word that may deny, limit, report, quote or joke. */
const DOUBT = new Set(("not no never none nor neither nothing nobody without stop stopped ever cancel forget ignore wrong "
  + "if unless when whenever while until till except only once but however though although or whether provided depending tonight tomorrow "
  + "who whom what which why how should would could might may maybe perhaps probably did does "
  + "said says say saying told tells tell telling asked asks ask wrote writes write texted emailed claims claimed thinks thought heard according "
  + "quote quotes quoted example string text phrase sentence word words title lyrics song line translate translation translated means code "
  + "joke joking kidding jk lol haha sarcasm sarcastic seriously pretend imagine suppose supposedly wish hope").split(" "));
/** Common in English and in no other language written with these letters. */
const ENGLISH = new Set("my the you your i'm i've it's they and with this that been can thanks her their".split(" "));

const PLAIN_MARKS = /^[\p{L}\p{M}\p{Nd}\p{White_Space}'\u2018\u2019.,;!\u3002\uFF01\uFF0C\u2013\u2014-]*$/u;
/** An apostrophe that stands in no word may be a quotation mark. */
const LOOSE_APOSTROPHE = /(?<!\p{L})['\u2018\u2019]|['\u2018\u2019](?!\p{L})/u;
const BREAK = /[\r\n\u0085\u2028\u2029]+|[.,;!\u3002\uFF01\uFF0C]+(?=\p{White_Space}|$)|\s+[-\u2013]+\s+|\s*\u2014\s*/u;
/** "can you update that?": asked of the agent, and about this save. */
const UPDATE_REQUEST = /(?<=^|[.,;!\r\n]\s*)(?:please )?(?:can|could|will|would) you (?:please )?(?:update|change|save|remember|note|fix|correct)(?: (?:that|it|this))?(?: please)?\s*\?/giu;
const PICTURE = /[\p{Extended_Pictographic}\uFE0F\u200D]+/gu;

const bare = (text: string): string[] => wordsOf(text).filter((word) => word !== CUT);

/** The clauses of `text`, or none when a mark in it may quote, ask or cut its words. */
function clausesOf(text: string): string[] {
  if (text.length > LONGEST || !PLAIN_MARKS.test(text) || LOOSE_APOSTROPHE.test(text) || /\.{2,}/.test(text)) return [];
  return text.split(BREAK).map((clause) => clause.trim()).filter(Boolean);
}

const doubts = (clause: string): boolean => bare(clause).some((word) => DOUBT.has(word));

/** The high bar. */
function isStated(message: string, quote: string, statement: string, name: string, wholeRule: boolean): boolean {
  const states = (clause: string) => saysOnly(clause, statement, name, wholeRule, wholeRule ? ROUND_A_RULE : NO_MORE);
  const clauses = clausesOf(message);
  return clauses.some(states) && clausesOf(quote).some(states) && clauses.every((clause) => states(clause) || FILLER.has(comparable(clause))
    || (!doubts(clause) && comparable(clause).split(" ").some((word) => ENGLISH.has(word))));
}

/** The low bar. */
function isReturnedTo(message: string, quote: string, statement: string, apart: readonly string[]): boolean {
  if (apart.length === 0) return false;
  const own = new Set(bare(statement));
  const returns = (clause: string) => {
    const words = bare(clause.replace(/\b(from now on|from today on|from today)\b/gi, " "));
    return words.length > 1 && !ASKS_FIRST.has(words[0]) && apart.every((word) => words.includes(word))
      && words.every((word) => RETURNING.has(word) || own.has(word) || withUser(word).some((form) => own.has(form)));
  };
  const clauses = clausesOf(message.replace(UPDATE_REQUEST, " ").replace(PICTURE, ", "));
  return clauses.some(returns) && clausesOf(quote).some(returns) && clauses.every((clause) => returns(clause) || !doubts(clause));
}

/** What a statement is wanted for. `wholeRule`: the user is on record with its exact
 *  opposite. `apart`: it is only to be the newest again, and these words tell it from
 *  what they said since; without it, something they said ends. */
export interface Wanted { wholeRule: boolean; apart?: readonly string[] }

/** Whether code sees `message` say `statement`, in the words `quote` of it. */
export function readsAsSaid(message: string, quote: string, statement: string, name: string, { wholeRule, apart }: Wanted): boolean {
  if (!isQuote(quote) || !quoteMatcher([message])(quote)) return false;
  return isStated(message, quote, statement, name, wholeRule) || (!wholeRule && !!apart && isReturnedTo(message, quote, statement, apart));
}

/** The words that tell `statement` from the nearest of `others`: "tea", of two that are
 *  the same but for tea and coffee. */
export function wordsApart(statement: string, others: readonly string[]): string[] {
  const words = [...new Set(bare(statement))];
  const missing = others.map((other) => { const has = new Set(bare(other)); return words.filter((word) => !has.has(word)); });
  return missing.sort((a, b) => a.length - b.length)[0] ?? [];
}
