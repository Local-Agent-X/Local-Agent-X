/**
 * Whether a message of the user's is a statement and nothing else: the proof that lets
 * a save end what they said before (owner-proof.ts ownerNowSays). It compares
 * words in order. No share of words, no likeness, no reading of what a sentence means.
 *
 * The whole message is the statement. No other sentence can be shown to be unrelated
 * ("Just kidding, leave it as it was" shares no word with what it takes back), so a
 * message that says anything more proves nothing.
 *
 * What the message may be made of (PLAIN): letters with the marks of their own script,
 * digits, spaces and line breaks, and right after a word one "." or "," or any "!"
 * (their full-width forms too); inside a word an apostrophe between letters, or a "."
 * or "," between digits. Any other character anywhere (an emoji, a dash or hyphen, a
 * bracket, a quotation or question mark, a markdown mark, "...", a strike-through) may
 * deny, quote or limit the words, and means not proven, whatever the statement holds.
 *
 * Everything that is forgiven, in full:
 * - Letter case, spacing, how letters are composed, curly apostrophes, the marks the
 *   message ends in, and in the statement "@" before a name.
 * - A contraction and its long form: n't (can't, won't), I'm, I've.
 * - Who is meant: I / me is "User", "the user" or the whole name USER.md gives, and "my"
 *   the same with 's. Not a first name alone, which somebody else may have, and not
 *   "you", which may be anybody.
 *   I, me, my and the whole name are the only proof that a message is about the user: one that says
 *   "user", "agent" or "assistant", or a part of the user's name alone, may mean somebody
 *   else ("The user can export data", of an app), and is not proven, whatever is saved.
 * - After an "I" so read, the verb as it goes with "User": am / is, have / has, do /
 *   does, else with s, es or ies added ("I eat meat", "User eats meat").
 * - Set off by a comma, a stop or a line break, before it: hi, hello, hey, ok, okay,
 *   actually, please, from now on; after it: please, thanks, thank you, from now on.
 * - With no mark, before it: "please", "from now on", and "I want you to", "I would like
 *   you to", "I'd like you to", each of these three with an "always" after it. Where one
 *   of these is no such opening ("Please is a word I use"), what is left is no statement.
 * - With no mark, after it: "from now on", and only when the user is known to have said
 *   the same words as a whole rule before (`wholeRule`): in "Never say from now on" it
 *   is what is not to be said.
 * Any other word counts, and so does a comma left between words: "No, greet me", "greet
 * me, not". A message ending in a bare "no" or "not" is never proven: with nothing after
 * it to deny, it denies what stands before.
 * Each is one way only: what the statement has and the message lacks is never forgiven.
 * Another word at either end ("greet me in Spanish lol") is part of what they said: a
 * statement without it is not proven, one with it is no exact opposite of anything.
 *
 * Misses, all to the safe side: other wordings (some of which a model may judge,
 * owner-judged.ts), a request among others in one message, a list with commas, hyphened
 * words, a first name in the statement where USER.md has more, "greet me in Spanish
 * please" with no comma, "his" or "her" for the user.
 * Read wrongly, where a name opens with one of the words above or holds an "I": "Hey, Jude
 * is my song" as "Jude is my song", "Please Please Me is my favourite album" as "Please Me
 * is …", "World War I ended" as "World War User ended". Nobody saves those as facts.
 * It cannot tell a joke or sarcasm said with nothing else, nor "I read" now from "I
 * read" then, nor what the words answer: "Greet me in Spanish" after "What should I
 * stop doing?" reads as the rule. An answer is not refused, because "Which one stands?"
 * is what the agent is told to ask.
 */
import { comparable } from "./owner-quote.js";

export const phrases = (...all: string[]) => all.map((phrase) => phrase.split(" "));
const REQUEST = phrases("i want you to", "i would like you to", "i'd like you to");
const OPENING = [...phrases("please", "from now on"), ...REQUEST.map((words) => [...words, "always"]), ...REQUEST];
const SET_OFF_BEFORE = phrases("hi", "hello", "hey", "ok", "okay", "actually", "please", "from now on");
const SET_OFF_AFTER = phrases("please", "thanks", "thank you", "from now on");
const FROM_NOW_ON = phrases("from now on");

const anyOf = (all: string[][]) => all.map((words) => words.join("\\s+").replace(/'/g, "['\u2018\u2019]")).join("|");
const OPENS = new RegExp(`^(?:(?:${anyOf(SET_OFF_BEFORE)})(?:[.,]|!+)\\s+|(?:${anyOf(OPENING.filter((words) => !words.includes("always")))})\\s+)`, "i");

/** `text` without the openings above that add nothing: "Please never call me Pete" is "never
 *  call me Pete". An "always" is left: it is part of the rule. For reading a rule on record as the proof reads a message. */
export function withoutOpening(text: string): string {
  const left = text.replace(OPENS, "");
  return left === text ? text : withoutOpening(left);
}

/** A mark of no one script (a strike-through, a variation selector) belongs to no word. */
const LETTERS = String.raw`(?:[\p{L}\p{Nd}]|(?!\p{Script=Inherited})\p{M})+`;
const WORD = String.raw`${LETTERS}(?:(?:(?<=[\p{L}\p{M}])['\u2018\u2019](?=\p{L})|(?<=\p{Nd})[.,](?=\p{Nd}))${LETTERS})*`;
const MARK = String.raw`(?:[.,\u3002\uFF0C]|[!\uFF01]+)`;
const PLAIN = new RegExp(String.raw`^\p{White_Space}*${WORD}(?:${MARK}?\p{White_Space}+${WORD})*${MARK}?\p{White_Space}*$`, "u");
/** Longer than any rule; what follows reads it at every start and end. */
const LONGEST = 1000;

/** Stands between two words for the mark or line break there. */
export const CUT = "";

/** The words of `text`, with a CUT where a mark or a line break parts them. */
export function wordsOf(text: string): string[] {
  const words = text.trim().split(/[\r\n\u0085\u2028\u2029]+/).flatMap((line, i) => [
    ...(i > 0 ? [CUT] : []),
    ...comparable(line).split(" ").flatMap((given) => {
      const word = given.replace(/(?:[.,\u3002\uFF0C]|[!\uFF01]+)$/u, "");
      return word === given ? [word] : [word, CUT];
    }),
  ]);
  return words.flatMap((word) => {
    if (word === "i'm") return ["i", "am"];
    if (word === "i've") return ["i", "have"];
    if (word === "cannot" || word === "can't") return ["can", "not"];
    if (word === "won't") return ["will", "not"];
    return /.n't$/.test(word) ? [word.slice(0, -3), "not"] : [word];
  }).filter((word, i, all) => word !== CUT || all[i - 1] !== CUT);
}

/** `words` without the marks they end in. */
const unended = (words: string[]): string[] => words.slice(0, words.findLastIndex((word) => word !== CUT) + 1);

const startsWith = (words: string[], phrase: string[]) => words.length > phrase.length && phrase.every((word, i) => words[i] === word);
const endsWith = (words: string[], phrase: string[]) => words.length > phrase.length && phrase.every((word, i) => words[words.length - phrase.length + i] === word);

/** Phrases a caller forgives beside those above, before and after, with a mark or without. */
export interface AlsoForgiven { before: string[][]; after: string[][] }
const NOTHING_MORE: AlsoForgiven = { before: [], after: [] };

/** `words`, and what is left of them as each opening that adds nothing is taken off. */
function withoutOpenings(words: string[], also: string[][]): string[][] {
  const setOff = SET_OFF_BEFORE.find((phrase) => startsWith(words, [...phrase, CUT]));
  const opening = setOff ? [...setOff, CUT] : [...also.map((phrase) => [...phrase, CUT]), ...OPENING, ...also].find((phrase) => startsWith(words, phrase));
  return [words, ...(opening ? withoutOpenings(words.slice(opening.length), also) : [])];
}

/** `words`, and what is left of them as each closing that adds nothing is taken off. */
function withoutClosings(words: string[], wholeRule: boolean, also: string[][]): string[][] {
  const setOff = SET_OFF_AFTER.find((phrase) => endsWith(words, [CUT, ...phrase]));
  const closing = setOff ? [CUT, ...setOff] : [...also.map((phrase) => [CUT, ...phrase]), ...(wholeRule ? FROM_NOW_ON : []), ...also].find((phrase) => endsWith(words, phrase));
  return [words, ...(closing ? withoutClosings(words.slice(0, -closing.length), wholeRule, also) : [])];
}

const possessive = (who: string[]) => [...who.slice(0, -1), `${who.at(-1)}'s`];

/** The verb after "User", as it stands after "I". */
function withUser(verb: string): string[] {
  const irregular = new Map([["am", "is"], ["have", "has"], ["do", "does"]]).get(verb);
  return irregular ? [irregular] : [`${verb}s`, `${verb}es`, ...(verb.endsWith("y") ? [`${verb.slice(0, -1)}ies`] : [])];
}

/** Whether `said`, from its word `i` on, is `stated` from `j` on, person for person. */
function isSame(said: string[], stated: string[], user: string[][], i = 0, j = 0, afterUser = false): boolean {
  if (i === said.length) return j === stated.length;
  const word = said[i];
  if (word === CUT) return false;
  const who = word === "i" || word === "me" ? user : word === "my" ? user.map(possessive) : [];
  const stands = (words: string[]) => words.every((each, n) => stated[j + n] === each);
  return (stated[j] === word && isSame(said, stated, user, i + 1, j + 1))
    || (afterUser && withUser(word).includes(stated[j]) && isSame(said, stated, user, i + 1, j + 1))
    || who.some((words) => stands(words) && isSame(said, stated, user, i + 1, j + words.length, word === "i"));
}

const NOBODY_IN_PARTICULAR = new Set(["user", "agent", "assistant"]);

/** Whether `said` names somebody in a way that may mean another than the user or this
 *  agent: by a role, or by the first word of the user's `name` without the rest of it. */
function namesUnclearly(said: string[], name: string[]): boolean {
  const bare = said.map((word) => word.replace(/'s$/, ""));
  return bare.some((word, i) => NOBODY_IN_PARTICULAR.has(word) || (name.length > 1 && word === name[0] && !name.every((part, n) => bare[i + n] === part)));
}

const namedIn = (name: string): string[] => (name.trim() ? comparable(name).split(" ") : []);

/** The words of a statement on record. */
export const statedWords = (statement: string): string[] => unended(wordsOf(statement.replace(/(?<![^\p{White_Space}])@(?=\p{L})/gu, "")));

/** What a statement on record may call the user. */
export const userWords = (name: string): string[][] => [...phrases("user", "the user"), ...(name.trim() ? [namedIn(name)] : [])];

/** All of `message` in words, and what is left as each opening and closing that adds
 *  nothing is taken off; none when a mark or a name in it is not plain. */
export function readingsOf(message: string, name: string, wholeRule: boolean, also: AlsoForgiven): string[][] {
  if (message.length > LONGEST || !PLAIN.test(message.normalize("NFC"))) return [];
  const words = unended(wordsOf(message));
  if (["no", "not"].includes(words.at(-1)!) || namesUnclearly(words, namedIn(name))) return [];
  return withoutOpenings(words, also.before).flatMap((left) => withoutClosings(left, wholeRule, also.after));
}

/** Whether `message`, all the user wrote or said in it, is `statement` and nothing else.
 *  `name`: what USER.md calls them, "" when it does not say. `wholeRule`: the user is on
 *  record with the statement's words as a rule of their own, for or against. `also`: for a
 *  message a model judged to say it too (owner-clause.ts). */
export function saysOnly(message: string, statement: string, name: string, wholeRule = false, also = NOTHING_MORE): boolean {
  const stated = statedWords(statement);
  return stated.length > 0 && readingsOf(message, name, wholeRule, also).some((said) => isSame(said, stated, userWords(name)));
}
