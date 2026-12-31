/**
 * Whether a message of the user's is a statement and nothing else: the proof that lets
 * a save end what they said before (promotion-gate.ts ownerSaysExactly). It compares
 * words in order. No share of words, no likeness, no reading of what a sentence means.
 *
 * The whole message is the statement. No other sentence can be shown to be unrelated
 * ("Just kidding, leave it as it was" shares no word with what it takes back), so a
 * message that says anything more proves nothing. Nor does one with a question mark or
 * quotation marks anywhere: they may be asking, or repeating somebody.
 *
 * Everything that is forgiven, in full:
 * - Letter case, spacing, how letters are composed and curly apostrophes; one "." or
 *   any "!" ending the message or parting it from the words below; "@" before a name.
 * - A contraction and its long form: n't (can't, won't), I'm, I've.
 * - Who is meant: I / me is "User", "the user" or the name USER.md gives (whole, or its
 *   first word), and "my" the same with 's; "you" is "agent", "the agent", "assistant"
 *   or "the assistant", and "your" the same with 's.
 * - After an "I" so read, the verb as it goes with "User": am / is, have / has, do /
 *   does, else with s, es or ies added ("I eat meat", "User eats meat").
 * - Before it (LEADING) and after it (TRAILING), words that cannot deny, limit or
 *   attribute what they stand beside.
 * Each is one way only: what the statement has and the message lacks is never forgiven,
 * "always" included. Any word not listed is unknown, and an unknown word ("nunca",
 * "if", "today", "said", another name) means not proven.
 *
 * Misses, all to the safe side: other wordings ("Spanish greetings, please"), a request
 * among others in one message, commas the model left out, "his" or "her" for the user.
 * It cannot tell a joke or sarcasm said with nothing else, nor "I read" now from "I
 * read" then, nor what the words answer: "Greet me in Spanish" after "What should I
 * stop doing?" reads as the rule. An answer is not refused, because "Which one stands?"
 * is what the agent is told to ask.
 */
import { asks, comparable } from "./owner-quote.js";

const phrases = (...all: string[]) => all.map((phrase) => phrase.split(" "));
const LEADING = phrases("hi", "hello", "hey", "ok", "okay", "actually", "please", "always", "from now on",
  "i want you to", "i would like you to", "i'd like you to");
const TRAILING = phrases("please", "thanks", "thank you", "from now on");

const PAUSE = ",";
const STOP = ".";
const isMark = (word: string | undefined) => word === PAUSE || word === STOP;

/** The words of `text`, and the marks and line breaks between them. A mark this does
 *  not know stays on its word, so it is compared like a letter. */
function wordsOf(text: string): string[] {
  const words = text.trim().split(/[\r\n\u0085\u2028\u2029]+/).flatMap((line, i) => [
    ...(i > 0 ? [STOP] : []),
    ...comparable(line).split(" ").filter(Boolean).flatMap((given) => {
      const [, word, mark] = /^(.*?)((?<![.!])\.|!+|,|\u3002|\uFF01+|\uFF0C)?$/su.exec(given)!;
      return [word.replace(/^@/, ""), ...(mark ? [/[,\uFF0C]/.test(mark) ? PAUSE : STOP] : [])].filter(Boolean);
    }),
  ]);
  return words.flatMap((word) => {
    if (word === "i'm") return ["i", "am"];
    if (word === "i've") return ["i", "have"];
    if (word === "cannot" || word === "can't") return ["can", "not"];
    if (word === "won't") return ["will", "not"];
    return /.n't$/.test(word) ? [word.slice(0, -3), "not"] : [word];
  });
}

/** `words` without the marks they end in. */
function unended(words: string[]): string[] {
  const end = words.findLastIndex((word) => !isMark(word));
  return words.slice(0, end + 1);
}

/** `words`, and what is left of them as each phrase that adds nothing is taken off. */
function* readingsOf(words: string[]): Generator<string[]> {
  const left = [unended(words)];
  for (let at = left.pop(); at; at = left.pop()) {
    if (at.length === 0) continue;
    yield at;
    for (const phrase of LEADING) {
      if (!phrase.every((word, i) => at![i] === word)) continue;
      const rest = at.slice(phrase.length);
      left.push(rest.slice(Math.max(0, rest.findIndex((word) => !isMark(word)))));
      break;
    }
    const phrase = TRAILING.find((words) => words.every((word, i) => at![at!.length - words.length + i] === word));
    if (phrase) left.push(unended(at.slice(0, -phrase.length)));
  }
}

const possessive = (who: string[]) => [...who.slice(0, -1), `${who.at(-1)}'s`];
const AGENT = phrases("agent", "the agent", "assistant", "the assistant");

/** The verb after "User", as it stands after "I". */
function withUser(verb: string): string[] {
  const irregular = new Map([["am", "is"], ["have", "has"], ["do", "does"]]).get(verb);
  return irregular ? [irregular] : [`${verb}s`, `${verb}es`, ...(verb.endsWith("y") ? [`${verb.slice(0, -1)}ies`] : [])];
}

/** Whether `said`, from its word `i` on, is `stated` from `j` on, person for person. */
function isSame(said: string[], stated: string[], user: string[][], i = 0, j = 0, afterUser = false): boolean {
  if (i === said.length) return j === stated.length;
  const word = said[i];
  const who = word === "i" || word === "me" ? user : word === "my" ? user.map(possessive)
    : word === "you" ? AGENT : word === "your" ? AGENT.map(possessive) : [];
  const stands = (words: string[]) => words.every((each, n) => stated[j + n] === each);
  return (stated[j] === word && isSame(said, stated, user, i + 1, j + 1))
    || (afterUser && withUser(word).includes(stated[j]) && isSame(said, stated, user, i + 1, j + 1))
    || who.some((words) => stands(words) && isSame(said, stated, user, i + 1, j + words.length, word === "i"));
}

/** Whether `message`, all the user wrote or said in it, is `statement` and nothing else.
 *  `name`: what USER.md calls them, "" when it does not say. */
export function saysOnly(message: string, statement: string, name: string): boolean {
  if (asks(message) || /[\p{Quotation_Mark}`]/u.test(message.replace(/['\u2018\u2019]/g, ""))) return false;
  const stated = unended(wordsOf(statement));
  if (stated.length === 0 || stated.includes(STOP)) return false;
  const named = wordsOf(name).filter((word) => !isMark(word));
  const user = [...phrases("user", "the user"), ...(named.length > 0 ? [named, named.slice(0, 1)] : [])];
  for (const said of readingsOf(wordsOf(message))) if (isSame(said, stated, user)) return true;
  return false;
}
