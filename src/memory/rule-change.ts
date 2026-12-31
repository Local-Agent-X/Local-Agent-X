/**
 * Whether of two instructions to the agent the newer changes the older without denying it,
 * decided from their words alone.
 *
 * - The language it replies in: "Reply in English", then "Reply in German" or "in any
 *   language". One reply has one language, and what a language is called comes from the
 *   platform (Intl), so this is certain and the newer one takes the older one's place.
 * - The same but for one word: "Use metric units", then "Use imperial units". That may be a
 *   change, or one more rule ("Keep answers short", "Keep answers formal"), so both stay and
 *   the user is asked (fact-standoffs.ts).
 *
 * Any other change is not seen, and both stay: "Reply in English", then "Speak German".
 */
import { deniesOpening } from "./fact-opposites.js";
import { withoutOpening } from "./owner-statement.js";

const VARIETIES = ["en-GB", "en-US", "en-AU", "en-CA", "es-MX", "es-ES", "fr-CA", "pt-BR", "pt-PT", "zh-Hans", "zh-Hant"];
let languages: Set<string> | undefined;

/** What English calls each language, and "any language". */
function languageNames(): Set<string> {
  if (languages) return languages;
  const letters = [..."abcdefghijklmnopqrstuvwxyz"];
  const names = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" });
  const codes = [...letters.flatMap((a) => letters.map((b) => a + b)), ...VARIETIES];
  return languages = new Set(["any language", ...codes.flatMap((code) => names.of(code)?.toLowerCase() ?? [])]);
}

const wordsIn = (rule: string): string[] => withoutOpening(rule.trim()).replace(/(?:\.|!+)$/, "").replace(/^always /i, "").toLowerCase().split(/\s+/);

/** Whether both say what language to reply in, to the same person, and it is not the same. */
export function saysOtherLanguage(a: string, b: string): boolean {
  const [one, other] = [a, b].map((rule) => /^(?:reply|respond|answer)( .+)? in (.+)$/.exec(wordsIn(rule).join(" ")));
  return !!one && !!other && one[1] === other[1] && one[2] !== other[2] && [one[2], other[2]].every((language) => languageNames().has(language));
}

/** Whether they are the same but for one word, which is not the verb, with more than that in
 *  common. Of two prohibitions both may well hold. */
export function mayBeChangedRule(a: string, b: string): boolean {
  if (deniesOpening(a) || deniesOpening(b)) return false;
  const [one, other] = [wordsIn(a), wordsIn(b)];
  return one.length > 2 && one.length === other.length && one[0] === other[0] && one.filter((word, i) => word !== other[i]).length === 1;
}
