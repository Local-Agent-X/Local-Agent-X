/**
 * Whether of two instructions to the agent the newer changes the older without denying it,
 * decided from their words alone.
 *
 * - The language it replies in: "Reply in English", then "Reply in German" or "in any
 *   language". One reply has one language, and what a language is called comes from the
 *   platform (Intl), so this is certain and the newer one takes the older one's place.
 * - The same but for one word: "Use metric units", then "Use imperial units". That may be a
 *   change, or one more rule ("Keep answers short", "Keep answers formal"), so both stay and
 *   the user is asked (fact-standoffs.ts). Of a reply's language and something else said of
 *   it ("Reply in detail") both hold, and nobody is asked.
 *
 * Any other change is not seen, and both stay: "Reply in English", then "Speak German".
 */
import { deniesOpening } from "./fact-opposites.js";
import { withoutOpening } from "./owner-statement.js";

/** Those with a name of their own, beside each code of three letters. */
const VARIETIES = ["en-GB", "en-US", "en-AU", "en-CA", "es-MX", "es-ES", "fr-CA", "pt-BR", "pt-PT", "zh-Hans", "zh-Hant"];
let languages: Set<string> | undefined;

/** What English calls each language, and "any language". */
function languageNames(): Set<string> {
  if (languages) return languages;
  const letters = [..."abcdefghijklmnopqrstuvwxyz"];
  const names = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" });
  const codes = [...letters.flatMap((a) => letters.flatMap((b) => letters.map((c) => a + b + c))), ...VARIETIES];
  return languages = new Set(["any language", ...codes.flatMap((code) => names.of(code)?.toLowerCase() ?? [])]);
}

const wordsIn = (rule: string): string[] => withoutOpening(rule.trim()).replace(/(?:\.|!+)$/, "").replace(/^always /i, "").toLowerCase().split(/\s+/);

/** What each of two rules says a reply to the same person is to be in; undefined of any others. */
function repliesIn(a: string, b: string): Array<{ name: string; language: boolean }> | undefined {
  const [one, other] = [a, b].map((rule) => /^(?:reply|respond|answer)( .+)? in (.+)$/.exec(wordsIn(rule).join(" ")));
  if (!one || !other || one[1] !== other[1]) return undefined;
  return [one[2], other[2]].map((name) => ({ name, language: languageNames().has(name) }));
}

/** Whether both say what language to reply in, to the same person, and it is not the same. */
export function saysOtherLanguage(a: string, b: string): boolean {
  const said = repliesIn(a, b);
  return !!said && said[0].name !== said[1].name && said.every(({ language }) => language);
}

/** Whether they are the same but for one word, which is not the verb, with more than that in
 *  common. Of two prohibitions both may well hold, and of two languages that is known. */
export function mayBeChangedRule(a: string, b: string): boolean {
  if (deniesOpening(a) || deniesOpening(b)) return false;
  const [one, other] = [wordsIn(a), wordsIn(b)];
  if (one.length < 3 || one.length !== other.length || one[0] !== other[0] || one.filter((word, i) => word !== other[i]).length !== 1) return false;
  const said = repliesIn(a, b);
  return !said || said.every(({ language }) => !language);
}
