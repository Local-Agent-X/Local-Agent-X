/**
 * How an `act` instruction is read: what it asks for and which listed element
 * it means. act.ts carries it out and unread-button.ts asks first about the
 * element it would press, so both read it here.
 */
import type { DurableRef } from "../../browser/observation-types.js";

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

/** The listed element the instruction means, if any. */
export function actElement(act: ActInstruction, refs: DurableRef[]): DurableRef | undefined {
  // At least one field word (>2 chars) in an input-like ref's name/role/type.
  if (act.kind === "fill") return refs.find(r => FILL_ROLES.has(r.role) && act.needles.some(w => haystack(r).includes(w)));
  // A targetless click has no needles, and [].every() would match anything.
  if (act.kind !== "click" || act.needles.length === 0) return undefined;
  // Prefer a clickable-role ref; then fall back to ANY non-input ref whose
  // name/role matches every word. The fallback recovers clickables the role
  // set doesn't enumerate — icon buttons with an aria-label but no visible
  // text, treeitems, input[type=image] — which the old any-element match
  // clicked by ref and clickByText (visible-text only) cannot reach.
  return refs.find(r => CLICK_ROLES.has(r.role) && act.needles.every(w => haystack(r).includes(w)))
    ?? refs.find(r => !FILL_ROLES.has(r.role) && act.needles.every(w => haystack(r).includes(w)));
}
