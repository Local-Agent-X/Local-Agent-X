/**
 * How an `act` instruction is read: what it asks for and which listed element
 * it means. act.ts carries it out and unread-button.ts asks first about the
 * element it would press, so both read it here.
 */
import type { BrowserObservation, DurableRef } from "../../browser/observation-types.js";
import { asksAboutAnother, sameName } from "../../browser/single-press.js";
import { guessed } from "../../browser/text-match.js";

export type ActInstruction =
  | { kind: "fill"; field: string; value: string; needles: string[] }
  | { kind: "click"; target: string; needles: string[] }
  | { kind: "unclear" };

// Roles that accept a typed value (fill intent) vs. roles that respond to a
// click. The click set is deliberately broad; anything it misses is caught by
// the clickByText fallback in act.ts, so a conservative filter never strands the
// user — it just routes to the text-based resolver.
const FILL_ROLES = new Set(["textbox", "searchbox", "combobox"]);
const CLICK_ROLES = new Set([
  "button", "link", "checkbox", "radio", "switch", "tab", "option",
  "menuitem", "menuitemcheckbox", "menuitemradio", "combobox", "listbox",
]);

// role + accessible name + type, lowercased — the text a target phrase is
// matched against. Mirrors what the old snapshot line carried (`<role type=X>
// name`), so type-driven matches like "email" → <textbox type=email> survive.
function haystack(r: DurableRef): string {
  return `${r.role} ${r.name} ${r.type}`.toLowerCase();
}

/** "click the login button" → click "login"; "fill email with test@test.com" →
 *  fill "email". `value` is the call's own, used when the words carry none. */
export function parseActInstruction(instruction: string, value = ""): ActInstruction {
  const lowerInst = instruction.toLowerCase();
  const words = instruction.replace(/['"]/g, "").split(/\s+/);

  if (/\b(fill|type|enter|input|write|set)\b/.test(lowerInst)) {
    const withIdx = words.findIndex(w => w.toLowerCase() === "with");
    const fieldWords = words.slice(0, withIdx > 0 ? withIdx : words.length).filter(w => !/^(fill|type|enter|input|write|set|in|the|a|an)$/i.test(w));
    const valueWords = withIdx > 0 ? words.slice(withIdx + 1) : [];
    const field = fieldWords.join(" ").toLowerCase();
    return { kind: "fill", field, value: valueWords.join(" ") || value, needles: needlesOf(field) };
  }
  if (/\b(click|press|tap|select|choose|toggle|check|uncheck|submit|open)\b/.test(lowerInst)) {
    const targetWords = words.filter(w => !/^(click|press|tap|select|choose|toggle|submit|open|the|a|an|on|button|link)$/i.test(w));
    const target = targetWords.join(" ").toLowerCase();
    return { kind: "click", target, needles: needlesOf(target) };
  }
  return { kind: "unclear" };
}

const needlesOf = (phrase: string): string[] => phrase.split(" ").filter(w => w.length > 2);

/** Of the elements the words fit, one that is called exactly that, then one whose
 *  name begins with them, then the first listed ("Save" before "Save as draft").
 *  Of each, those that can be pressed as they are come first. */
const bestNamed = (words: string, fits: DurableRef[]): DurableRef | undefined => equallyNamed(words, fits)[0];
/** All that fit as well as that one. */
function equallyNamed(words: string, fits: DurableRef[]): DurableRef[] {
  const free = (list: DurableRef[]) => { const usable = list.filter((r) => !r.unusable); return usable.length > 0 ? usable : list; };
  const named = (test: (name: string) => boolean) => free(fits.filter((r) => test(oneLine(r.name))));
  return [named((name) => name === words), named((name) => name.startsWith(words)), free(fits)].find((list) => list.length > 0) ?? [];
}
const oneLine = (name: string): string => name.replace(/\s+/g, " ").trim().toLowerCase();

/** Why nothing is pressed for a click: the element called exactly what the words
 *  say cannot be pressed (browser/usable.ts). With the longer names to choose from. */
export function exactButUnusable(act: ActInstruction, match: DurableRef, refs: DurableRef[]): { why: string; longer: string[] } | null {
  if (act.kind !== "click" || !match.unusable || oneLine(match.name) !== act.target) return null;
  const longer = refs.filter((r) => !r.unusable && !FILL_ROLES.has(r.role) && oneLine(r.name) !== act.target && oneLine(r.name).includes(act.target)).map((r) => r.name);
  return { why: match.unusable, longer: [...new Set(longer)].slice(0, 5) };
}

/** Why nothing is pressed for a click whose words are only a guess at the element
 *  found; "" when they are not. An instruction is a sentence, not a name, so the only
 *  element that has its words is meant ("click the save button", "Save changes"),
 *  unless one was listed under exactly that name and is gone. Of several none is. */
export function actUnsure(act: ActInstruction, { currentRefs, wasListed }: Pick<BrowserObservation, "currentRefs" | "wasListed">): string {
  if (act.kind !== "click") return "";
  const best = clickFits(act, currentRefs);
  if (asksAboutAnother() || best.length === 0 || best.some(({ name }) => name === "" || sameName(name, act.target))) return "";
  const all = clickMatches(act, currentRefs), usable = all.filter((r) => !r.unusable), these = usable.length > 0 ? usable : all;
  return these.length > 1 || wasListed?.(act.target) ? guessed(act.target, [...new Set(these.map((r) => r.name))], currentRefs) : "";
}

/** The listed element the instruction means, if any. */
export function actElement(act: ActInstruction, refs: DurableRef[]): DurableRef | undefined {
  // At least one field word (>2 chars) in an input-like ref's name/role/type.
  if (act.kind === "fill") return bestNamed(act.field, refs.filter(r => FILL_ROLES.has(r.role) && act.needles.some(w => haystack(r).includes(w))));
  // A targetless click has no needles, and [].every() would match anything.
  if (act.kind !== "click" || act.needles.length === 0) return undefined;
  return clickFits(act, refs)[0];
}

/** The elements a click's words fit equally well. */
const clickFits = (act: Extract<ActInstruction, { kind: "click" }>, refs: DurableRef[]): DurableRef[] => equallyNamed(act.target, clickMatches(act, refs));

/** Every element that has a click's words. */
function clickMatches(act: Extract<ActInstruction, { kind: "click" }>, refs: DurableRef[]): DurableRef[] {
  if (act.needles.length === 0) return [];
  // Prefer a clickable-role ref; then fall back to ANY non-input ref whose
  // name/role matches every word. The fallback recovers clickables the role
  // set doesn't enumerate — icon buttons with an aria-label but no visible
  // text, treeitems, input[type=image] — which the old any-element match
  // clicked by ref and clickByText (visible-text only) cannot reach.
  const fits = (roleFits: (role: string) => boolean) => refs.filter(r => roleFits(r.role) && act.needles.every(w => haystack(r).includes(w)));
  const clickable = fits(role => CLICK_ROLES.has(role));
  return clickable.length > 0 ? clickable : fits(role => !FILL_ROLES.has(role));
}
