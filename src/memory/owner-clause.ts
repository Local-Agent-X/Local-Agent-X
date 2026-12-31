/**
 * What code can see of a message a model judged to say a statement in loose words
 * (owner-judged.ts). A model may be wrong, so its yes counts only where the message also
 * looks like one here.
 *
 * For the user this means: loose wording counts only when the message is nothing but the
 * change itself. Anything said beside it makes the agent ask which one stands. So "you can
 * greet me in Spanish again" retires "never greet me in Spanish", and "greet me in Spanish
 * from today, my mother-in-law moved in" does not: no list can tell an explanation from
 * "scratch that", "my son begged me" or "in your dreams".
 *
 * All of the message is accounted for by the lists below: openings, the change, closings.
 * A word, a mark, an emoji or a language that is on none of them is not proven, and both
 * statements stay. Two bars, by what the change may look like:
 *
 * - High, for all that ends, retires or drops something the user said, a "never" above all:
 *   the change IS the statement, by the exact proof's own reading (owner-statement.ts).
 * - Low, only for which of two of the user's own statements is the newest: tea, then
 *   coffee, then "back to tea". The change may be all that the statement says they hold to
 *   ("tea", of "User prefers tea"), in one of the forms of isReturnedTo. No word of that may
 *   be missing, whatever the other statement has: it may limit the rest or turn it round
 *   ("tea in the morning", "tea less"). And it has to hold what sets it apart (`apart`). What was said in between stays
 *   current, and is not ended later either on the strength of that order (`orderProvenAt`).
 *
 * Never on a list, and never to be added: a word that limits ("today", "this week", "for
 * the demo", "at work"), which makes an exception and no change; one that reports or names
 * somebody else; one that doubts or jokes. A limit counts only where the statement has it
 * too ("back to tea in the mornings").
 *
 * The lists are English. In any other language only the exact proof works, and the agent
 * asks. What this still cannot tell: a joke with nothing beside it, and whether "greet me in
 * Spanish again" is meant for once.
 */
import { isQuote, quoteMatcher } from "./owner-quote.js";
import { CUT, phrases, readingsOf, saysOnly, statedWords, userWords, wordsOf, type AlsoForgiven } from "./owner-statement.js";

const STARTING = ["from now on", "from today on", "from today", "starting today", "starting now"];
/** Openings of any change, beside those of the exact proof. */
const OPENINGS = ["hi", "hello", "hey", "ok", "okay", "alright", "well", "yes", "yeah", "actually", "please",
  "i changed my mind", "i have changed my mind", "on second thought", "on second thoughts", ...STARTING];
const CLOSINGS = ["please", "thanks", "thank you", ...STARTING];
/** Closings of a rule whose words the user is on record with, for or against, and of what
 *  they say of themselves: elsewhere "again" may be part of what is not to be said. */
const ONCE_MORE = ["again"];
/** Only of such a rule, and beside "you" or "I": "greet me in Spanish now" may be meant for
 *  this once, as "I can't swim now" may. */
const FROM_HERE = ["now"];
const LEAVE = ["you can now", "you can", "you may now", "you may", "feel free to"];

const CHANGE: AlsoForgiven = { before: phrases(...OPENINGS), after: phrases(...CLOSINGS) };
const OF_THEMSELVES: AlsoForgiven = { ...CHANGE, after: phrases(...CLOSINGS, ...ONCE_MORE) };
const RULE: AlsoForgiven = { before: phrases(...OPENINGS, ...LEAVE), after: phrases(...CLOSINGS, ...ONCE_MORE) };
const RETURN: AlsoForgiven = { before: CHANGE.before, after: phrases(...CLOSINGS, ...ONCE_MORE, ...FROM_HERE, "for me") };

/** Beginnings of a return, before what is gone back to. */
const BACK_TO = phrases("back to", "back on", "going back to", "switching back to", ...["am back to", "am back on", "am going back to", "am switching back to",
  "went back to", "switched back to", "changed back to", "moved back to", "returned to",
  "have gone back to", "have switched back to", "have changed back to", "have moved back to", "have returned to"].map((phrase) => `i ${phrase}`));
/** What the user may say they do "again". */
const DOING = phrases(...["am drinking", "am using", "am eating", "am wearing", "am on"].map((phrase) => `i ${phrase}`));
/** The same, or "now": of the others that may be meant of this minute. */
const DO = phrases(...["prefer", "drink", "use", "eat", "wear"].map((phrase) => `i ${phrase}`));
/** What may follow it where nothing goes before: "tea again for me from now on". */
const LASTING = phrases(...["", "again ", "for me ", "again for me ", "for me again "].flatMap((again) => STARTING.map((start) => again + start)));

/** Verbs of a statement that say what the user holds to, so that naming it is enough. */
const HOLDS_TO = phrases("prefers", "likes", "loves", "drinks", "uses", "eats", "wears", "is drinking", "is using", "is eating", "is wearing", "is on", "is back on", "is back to");
/** The parts of a day or a week, which may stand in the plural. */
const TIMES = new Set(["morning", "afternoon", "evening", "night", "weekend", "weekday"]);

/** Emoji that say nothing. Any other may ("\u{1F644}", "\u{1F6AB}"). */
const SMILES = /\s*(?:[\u{1F60A}\u{1F642}\u{1F600}\u{1F603}\u{1F604}\u{1F601}\u263A\u{1F44D}\u{1F44C}\u{1F64F}\u2764\u{1F389}][\uFE0F\u{1F3FB}-\u{1F3FF}]*)+/gu;
const DASH = /\s+[-\u2013]+\s+|\s*\u2014\s*|;(?=\s)/gu;
/** "greeting" after one of these: "start greeting me in Spanish". */
const TAKE_UP = /\b(?:start|resume|go back to) (\p{L}{2,})ing\b/iu;
/** After what is gone back to, and only of the agent: "I went back to tea, can you update that?" */
const UPDATE_REQUEST = /[.,!\r\n]\s*(?:please )?(?:can|could) you (?:please )?(?:update|save|remember|note) (?:that|this|it)(?: please)?\s*\?\s*$/iu;

const plainly = (message: string): string => message.replace(SMILES, "").replace(DASH, ", ");

/** `message`, and with the verb of "start greeting me" as a rule has it: greet, use, stop. */
const asRules = (message: string): string[] => {
  const stem = TAKE_UP.exec(message)?.[1];
  return stem ? [message, ...[stem, `${stem}e`, stem.replace(/(\p{L})\1$/u, "$1")].map((verb) => message.replace(TAKE_UP, verb))] : [message];
};

const startsWith = (words: string[], phrase: string[]) => phrase.every((word, i) => words[i] === word);

const LEAVES = new RegExp(`^(?:${LEAVE.join("|")}) `, "i");
const AGAIN = new RegExp(` (?:${ONCE_MORE.join("|")})$`, "i");

/** A rule on record that gives leave to do something, as the thing itself: "You can use
 *  emojis again" is "use emojis". */
export const withoutLeave = (rule: string): string => rule.replace(LEAVES, "").replace(AGAIN, "");

/** The high bar. */
function isStated(message: string, statement: string, name: string, wholeRule: boolean): boolean {
  const rule = /\b(?:you|i)\b/iu.test(message) ? { ...RULE, after: [...RULE.after, ...phrases(...FROM_HERE)] } : RULE;
  const forgiven = wholeRule ? rule : userWords(name).some((user) => startsWith(statedWords(statement), user)) ? OF_THEMSELVES : CHANGE;
  return asRules(message).some((said) => saysOnly(said, statement, name, wholeRule, forgiven));
}

/** Where the user holds to something by `stated`, what that is; else nothing. */
function heldTo(stated: string[], name: string): string[] {
  for (const user of userWords(name)) for (const verb of HOLDS_TO) if (startsWith(stated, [...user, ...verb])) return stated.slice(user.length + verb.length);
  return [];
}

/** The low bar. */
function isReturnedTo(message: string, statement: string, name: string, apart: readonly string[]): boolean {
  const said = message.replace(UPDATE_REQUEST, "");
  if (apart.length > 0 && saysOnly(said, statement, name, false, RETURN)) return true;
  const held = heldTo(statedWords(statement), name);
  if (!apart.some((word) => held.includes(word))) return false;
  /** `words` are all of what is held to. */
  const names = (words: string[]) => words.length === held.length
    && words.every((word, i) => word === held[i] || (TIMES.has(held[i]) && word === `${held[i]}s`));
  const between = (words: string[], before: string[][], after: string[][]) => before.some((start) => startsWith(words, start)
    && after.some((end) => startsWith(words.slice(words.length - end.length), end) && names(words.slice(start.length, words.length - end.length))));
  return readingsOf(said, name, false, RETURN).some((words) => between(words, BACK_TO, [[]])
    || between(words, DOING, phrases(...ONCE_MORE)) || between(words, DO, phrases(...ONCE_MORE, ...FROM_HERE)) || between(words, [[]], LASTING));
}

/** What a statement is wanted for. `wholeRule`: the user is on record with its exact
 *  opposite. `apart`: it is only to be the newest again, and these words tell it from
 *  what they said since; without it, something they said ends. */
export interface Wanted { wholeRule: boolean; apart?: readonly string[] }

/** Whether code sees `message` say `statement` and nothing beside it. `quote`: the words of it
 *  the model rests on, which have to stand in it and be more than one. */
export function readsAsSaid(message: string, quote: string, statement: string, name: string, { wholeRule, apart }: Wanted): boolean {
  if (!isQuote(quote) || !quoteMatcher([message])(quote) || bare(quote).length < 2) return false;
  const said = plainly(message);
  return isStated(said, statement, name, wholeRule) || (!wholeRule && !!apart && isReturnedTo(said, statement, name, apart));
}

const bare = (text: string): string[] => wordsOf(text).filter((word) => word !== CUT);

/** The words that tell `statement` from the nearest of `others`: "tea", of two that are
 *  the same but for tea and coffee. */
export function wordsApart(statement: string, others: readonly string[]): string[] {
  const words = [...new Set(bare(statement))];
  const missing = others.map((other) => { const has = new Set(bare(other)); return words.filter((word) => !has.has(word)); });
  return missing.sort((a, b) => a.length - b.length)[0] ?? [];
}
