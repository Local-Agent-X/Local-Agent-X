/**
 * Whether two statements cannot both be so, decided from their words alone: the
 * same words in the same order but for one negation, and that negation is the main
 * clause's. fact-corrections.ts ends the older of two such facts, so the answer is
 * yes only when that is certain. Shared words with a negation somewhere
 * (contradiction-sweep.ts) are a likeness, not an answer.
 *
 * Whose negation it is, is read from its place: "can't", "does not" or "never"
 * directly after the statement's subject, which is known because it is a name the
 * fact is filed under, or "User" or "The agent". Anywhere else it may be about
 * something the statement only mentions: "has a friend who can't swim" and "has a
 * friend who can swim" are two friends, "Don't Stop" is a song.
 *
 * Everything else is no opposite here, both facts stay, and the resolver judges
 * them: "no" and "no longer" ("has no car"), another number ("lives at 12" / "at
 * 14", which may be two jobs, engines or hours), a rule with no subject ("Do not
 * greet Peter"), a subject that is no name on file ("User's son"), two negations,
 * other negations ("hardly", "without") and other languages (the list is English
 * and short), a reworded correction. The past is left out on purpose: "did not
 * call" and "was not at home" are about one time, and so is the fact that says the
 * reverse.
 */
import { hasNegation, withoutPolarity } from "./contradiction-sweep.js";
import { slugify } from "./utils.js";
import { withoutLeave } from "./owner-clause.js";
import { withoutOpening } from "./owner-statement.js";
import { sameTextKey } from "./index-facts-invalidate.js";

/** Each contraction as the word it negates. */
const CONTRACTIONS = new Map([
  ["can't", "can"], ["cant", "can"], ["cannot", "can"], ["won't", "will"],
  ["isn't", "is"], ["isnt", "is"], ["aren't", "are"], ["arent", "are"],
  ["hasn't", "has"], ["hasnt", "has"], ["haven't", "have"], ["havent", "have"],
  ["shouldn't", "should"], ["shouldnt", "should"], ["mustn't", "must"],
  ["don't", "do"], ["dont", "do"], ["doesn't", "does"], ["doesnt", "does"],
]);
/** Present-tense words "not" follows. */
const NEGATED_BY_NOT = new Set(CONTRACTIONS.values());
const IRREGULAR = new Map([["have", "has"], ["be", "is"]]);

/** The forms the verb of "does not <verb>" may take without it. */
function thirdPerson(verb: string): string[] {
  const irregular = IRREGULAR.get(verb);
  if (irregular) return [irregular];
  return [`${verb}s`, `${verb}es`, ...(verb.endsWith("y") ? [`${verb.slice(0, -1)}ies`] : [])];
}

/** A statement, and the names it is filed under. */
interface Said { content: string; entities: string[] }

/** Whether `words`, all that stands before the negation, are the statement's subject. */
function isSubject(words: string[], entities: string[]): boolean {
  const name = words.join(" ");
  return /^(?:the )?(?:user|agent)$/.test(name) || (name !== "" && entities.some((entity) => slugify(entity) === slugify(name)));
}

/** What `said` denies, as the texts that would say it; none when it denies nothing
 *  known here, more than one thing, or something its subject is not the subject of. */
export function deniedBy(said: Said): string[] {
  const words = sameTextKey(said.content, true).split(" ").filter((word) => word !== "anymore");
  const negations = words.flatMap((word, i) => (["not", "never", "no"].includes(word) || CONTRACTIONS.has(word) ? [i] : []));
  if (negations.length !== 1) return [];
  const [at] = negations;
  const [word, next] = [words[at], words[at + 1]];
  const verb = word === "not" && NEGATED_BY_NOT.has(words[at - 1]) ? words[at - 1] : CONTRACTIONS.get(word);
  const subject = words.slice(0, word === "not" ? at - 1 : at);
  if (next === undefined || (!verb && word !== "never") || !isSubject(subject, said.entities)) return [];
  const after = words.slice(at + 1);
  const without = word === "never" ? [after, ["always", ...after]]
    : verb === "do" ? [[verb, ...after], after]
      : verb === "does" ? [[verb, ...after], ...thirdPerson(next).map((form) => [form, ...after.slice(1)])]
        : [[verb!, ...after]];
  return without.map((rest) => [...subject, ...rest].join(" "));
}

export function areOpposites(a: Said, b: Said): boolean {
  return deniedBy(a).includes(sameTextKey(b.content, true)) || deniedBy(b).includes(sameTextKey(a.content, true));
}

/** What opens a prohibition, English or not, and the lower-case word it must open: in "Never
 *  Eat Alone is a book I own" it opens a name, which nothing but its capital tells. A rule
 *  about a name ("Never Google people") is missed for it, to the safe side. "No" is not here:
 *  "No Doubt", "no 7" and "no one" are no rules, so "No saludar a Peter" has no opposite. */
const PROHIBITS = /^(?:[Nn]ever|[Nn]unca|[Dd]o not|[Dd]on't|[Dd]ont) (?=\p{Ll})/u;
/** What forbids to use a thing, with no word of denial: "Avoid emojis". */
const AVOIDS = /^[Aa]void (?:using )?(?=\p{Ll})/u;
/** Whether a rule opens by forbidding. */
export const deniesOpening = (rule: string): boolean => [PROHIBITS, AVOIDS].some((opens) => opens.test(withoutOpening(rule.trim()).replace(/\u2019/g, "'")));
/** What makes a rule of the rest and changes nothing in it, before a lower-case word as above. */
const ALWAYS = /^[Aa]lways (?=\p{Ll})/u;
/** Letters, digits, spaces and plain sentence marks. A sign ("❌", "≠", "~~"), a question
 *  mark, a bracket, or a mark that is written over any letter (struck out) says more. */
const PLAIN = /^(?:[\p{L}\p{Nd} .,!':;-]|(?!\p{Script=Inherited})\p{M})+$/u;

/** Whether `rule` is `prohibition` with its opening "never" or "do not" taken away and
 *  nothing else: the same words and marks in the same order, but for letter case, spacing
 *  and what ends the sentence, for what opens either and adds nothing ("please", "from now
 *  on", owner-statement.ts withoutOpening), and for the "always" a rule opens with, or the
 *  leave it gives ("you can use emojis again", owner-clause.ts withoutLeave). "Avoid" forbids
 *  to use a thing, and "don't avoid" or "don't always" denies a rule that opens so. A rule that holds a word of denial or another "always" is none, whatever
 *  the prohibition says. A negation further in is areOpposites' to judge, by
 *  whose it is. fact-corrections.ts and promotion-gate.ts ask it, and both want proof
 *  besides that the user says the rule. A name written small, or one the words run into
 *  ("Do not disturb mode is on"), is still read as a prohibition: the user would have to
 *  say the rest of it alone, word for word. */
export function isExactOpposite(rule: string, prohibition: string): boolean {
  const [said, forbidden] = [rule, prohibition].map((text) => withoutOpening(text.normalize("NFC").replace(/[\u2018\u2019]/g, "'")
    .trim().replace(/[ \t\u00a0]+/g, " ").replace(/(?:\.|!+)$/, "")));
  if (!PLAIN.test(said) || !PLAIN.test(forbidden)) return false;
  const is = (PROHIBITS.test(forbidden) ? forbidden.replace(PROHIBITS, "") : AVOIDS.test(forbidden) ? forbidden.replace(AVOIDS, "use ") : undefined)?.toLowerCase();
  const denies = (words: string) => hasNegation(words) || withoutPolarity(words) !== words || words.split(" ").some((word) => word === "nunca" || CONTRACTIONS.has(word));
  const plain = said.replace(ALWAYS, "");
  // "Don't avoid emojis", "Don't always reply in English": the whole rule is denied, its opening too.
  const rest = [ALWAYS, AVOIDS].find((opens) => opens.test(said));
  return [plain, withoutLeave(plain)].map((text) => text.toLowerCase()).some((words) => is === words && !denies(words))
    || (!!rest && PROHIBITS.test(forbidden) && is === said.toLowerCase() && !denies(said.replace(rest, "").toLowerCase()));
}
