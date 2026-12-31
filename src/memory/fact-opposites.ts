/**
 * Whether two statements cannot both be so, decided from their words alone: the
 * same words in the same order but for one negation, or but for the number a
 * one-value slot holds ("lives at 12 Oak Street" / "lives at 14 Oak Street").
 * fact-corrections.ts ends the older of two such facts, so the answer is yes
 * only when nothing else differs. Shared words with a negation somewhere
 * (contradiction-sweep.ts) are a likeness, not an answer.
 *
 * It needs a list of negations, and the list is English and short. Everything
 * it does not know ("hardly", "without", "used to", another language, two
 * negations, a reworded correction) is no opposite here: both facts stay, and
 * the resolver judges them. The past is left out on purpose: "did not call" and
 * "was not at home" are about one time, and so is the fact that says the reverse.
 */
import { EXCLUSIVE_PREDICATES, hasNegation, withoutPolarity } from "./contradiction-sweep.js";
import { splitWords } from "./text-utils.js";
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

/** The statement with the negation at `at` taken out, in each way it may be worded. */
function withoutNegation(words: string[], at: number): string[][] {
  const [before, word, next] = [words.slice(0, at), words[at], words[at + 1]];
  const after = words.slice(at + 1);
  if (next === undefined) return [];
  if (word === "never") return [[...before, ...after], [...before, "always", ...after]];
  if (word === "no" && next === "longer") return [[...before, ...after.slice(1)]];
  const last = before.at(-1) ?? "";
  if (word === "no") {
    return ["is", "has", "have"].includes(last) ? [[], ["a"], ["an"]].map((article) => [...before, ...article, ...after]) : [];
  }
  const verb = word === "not" ? (NEGATED_BY_NOT.has(last) ? last : undefined) : CONTRACTIONS.get(word);
  if (!verb) return [];
  const start = word === "not" ? before.slice(0, -1) : before;
  const plain = [...start, verb, ...after];
  if (verb === "do") return [plain, [...start, ...after]];
  if (verb === "does") return [plain, ...thirdPerson(next).map((form) => [...start, form, ...after.slice(1)])];
  return [plain];
}

/** What `text` denies, as the texts that would say it; none when it denies nothing
 *  known here, or more than one thing. */
export function deniedBy(text: string): string[] {
  const words = sameTextKey(text, true).split(" ").filter((word) => word !== "anymore");
  const negations = words.flatMap((word, i) => (["not", "never", "no"].includes(word) || CONTRACTIONS.has(word) ? [i] : []));
  return negations.length === 1 ? withoutNegation(words, negations[0]).map((said) => said.join(" ")) : [];
}

/** The texts differ in one number, and it is what a verb of one value ("lives at") holds. */
function otherNumberInSlot(a: string, b: string): boolean {
  const [left, right] = [a, b].map((text) => sameTextKey(text, true).split(" "));
  if (left.length !== right.length) return false;
  const differ = left.flatMap((word, i) => (word === right[i] ? [] : [i]));
  if (differ.length !== 1) return false;
  const at = differ[0];
  return /^\d+$/.test(left[at]) && /^\d+$/.test(right[at])
    && ["at", "in", "on"].includes(left[at - 1]) && EXCLUSIVE_PREDICATES.has(left[at - 2]);
}

export function areOpposites(a: string, b: string): boolean {
  return deniedBy(a).includes(sameTextKey(b, true)) || deniedBy(b).includes(sameTextKey(a, true)) || otherNumberInSlot(a, b);
}

/** Whether `rule` is `prohibition` without its "never": the same words in the same
 *  order. What stands in for a second opinion where nobody can give one. It reads
 *  every negation the never-rule reads (hasNegation), other languages' too, where
 *  areOpposites knows English only: it is asked of a rule against a prohibition,
 *  never to end a fact on its own. */
export function isExactOpposite(rule: string, prohibition: string): boolean {
  const words = (text: string) => splitWords(withoutPolarity(text)).join(" ");
  return hasNegation(prohibition) && !hasNegation(rule) && words(rule) !== "" && words(rule) === words(prohibition);
}
