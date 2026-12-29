/**
 * Which control a click by words takes. Here the agent gave the words itself, so
 * a control that only has them in its name may be meant: but one that is called
 * exactly that goes first ("Save" before "Save as draft"), then one whose name
 * begins with them (a name copied from a list may have been cut), then one that
 * has them anywhere. Text in no control comes last. Only the best kind of match is
 * tried: when "Save" is there and covered, "Save as draft" is not pressed for it.
 * And when the one called exactly that cannot be pressed (usable.ts), nothing is:
 * "Delete all" is not what "Delete" meant because "Delete" is off. The answer says
 * why it cannot, and which longer names there are, to choose from by name.
 * Nor is anything when a longer name says more than the words do (`unsureOf`):
 * "Delete all" is not what "Delete" meant, and the answer names what is there. A
 * counter or a mark beside the words says no more ("Checkout (2)").
 * The answer says what the control taken is called when that is not the
 * words, and how many there were.
 */
import { FACTS_HELPERS, type ControlFacts } from "./control-facts.js";
import { sanitizeText } from "./observation-format.js";
import { sameButMarked } from "./name-marks.js";
import { asksAboutAnother, NotPressed, sameName } from "./single-press.js";
import { HIT_HELPERS } from "./press-point.js";
import { USABLE_HELPERS } from "./usable.js";

/** The words as whole, first and any part of a name, whatever the case and the line breaks. */
export function wordForms(words: string): RegExp[] {
  const said = words.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
  return [new RegExp(`^\\s*${said}\\s*$`, "i"), new RegExp(`^\\s*${said}`, "i"), new RegExp(said, "i")];
}

export interface TextPick {
  /** Which of the elements, -1 when none is drawn. */
  at: number;
  /** It is a control, or looks like one. */
  control: boolean;
  name: string;
  count: number;
  /** What the controls that fit as well are called, each name once. */
  names?: string[];
  /** Why none of the controls here can be pressed, when none can. */
  unusable?: string;
  /** The control taken, when it is one, for whoever judges it before it is pressed. */
  taken?: ControlFacts;
}

/** `pressable(el)`: the control the element is in, or itself when it is drawn as one; `calledBy(el)`, its name; and `heldBy(el, words)`. In-page source. */
export const PRESSABLE_HELPERS = `
	const pressable = (el) => {
		const control = el.closest && el.closest('a[href],button,summary,label,input,[onclick],[role="button"],[role="link"],[role="menuitem"],[role="tab"],[role="checkbox"],[role="option"],[role="radio"],[role="switch"]');
		if (control) return control;
		return getComputedStyle(el).cursor === "pointer" ? el : null;
	};
	const calledBy = (el) => {
		const said = (el.getAttribute && el.getAttribute("aria-label")) || (el.tagName === "INPUT" && el.value) || el.textContent || "";
		return said.replace(/\\s+/g, " ").trim().slice(0, 121);
	};
	// What the words are held against: a control by its label or by all it shows; in a
	// row or a tile that takes the click, and is no button itself, the line they are in.
	const heldBy = (el, words) => {
		const shows = (n) => (n.textContent || "").replace(/\\s+/g, " ").trim(), control = pressable(el) || el;
		const region = !control.matches || !control.matches('a[href],button,summary,label,input,[role]');
		return [control, ...(region ? [el] : [])].map(shows).find((s) => s.toLowerCase() === words) || (region ? shows(el).slice(0, 121) : calledBy(control));
	};
`;

/** The driver hands elements only to a function; this one's source is text, as every page script here is.
 *  `usableOnly`: a control that cannot be pressed as it is does not count. `words`: flat and in small letters. */
export const pickByText = new Function("els", "of", `
	const { usableOnly, words: meant } = of;
${PRESSABLE_HELPERS}
${USABLE_HELPERS}
${FACTS_HELPERS}
	const drawn = els.filter((el) => {
		const r = el.getBoundingClientRect();
		return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
	});
	const all = drawn.filter(pressable);
	const controls = usableOnly ? all.filter((el) => !whyUnusable(pressable(el))) : all;
	if (usableOnly && controls.length === 0) return { at: -1, control: false, name: "", count: 0, unusable: all.length > 0 ? whyUnusable(pressable(all[0])) : undefined };
	// What something else lies over now may be behind a dialog: what is in front goes first.
	const relatedHit = (() => { ${HIT_HELPERS} return { relatedHit, deepHit }; })();
	const inFront = controls.filter((el) => {
		const r = el.getBoundingClientRect(), doc = el.ownerDocument, x = r.left + r.width / 2, y = r.top + r.height / 2, view = doc.documentElement;
		if (!doc.elementFromPoint || x < 0 || y < 0 || x >= view.clientWidth || y >= view.clientHeight) return true;
		return relatedHit.relatedHit(pressable(el), relatedHit.deepHit(doc, x, y));
	});
	const free = inFront.length > 0 ? inFront : controls;
	const el = free[0] || drawn[0];
	if (!el) return { at: -1, control: false, name: "", count: 0 };
	return { at: els.indexOf(el), control: controls.length > 0, name: calledBy(pressable(el) || el), count: new Set(controls.length ? controls.map(pressable) : drawn).size, names: [...new Set(free.map((el) => heldBy(el, meant)))].slice(0, 6), taken: controls.length > 0 ? { ...factsOf(pressable(el)), pressed: pressedControls(el) } : undefined };
`) as (els: unknown, of: { usableOnly: boolean; words: string }) => TextPick;

/** Declares `longerNames(roots, words, sends)`: the controls whose name has the words and
 *  more and that can be pressed, those that begin with them first. Beside
 *  PRESSABLE_HELPERS and USABLE_HELPERS. In-page source. */
export const LONGER_NAMES = `
	const longerNames = (roots, words, sends) => {
		const flatten = (s) => s.replace(/\\s+/g, " ").trim();
		const q = flatten(words).toLowerCase();
		const names = [];
		for (const root of roots) for (const el of root.querySelectorAll('a[href],button,[role="button"],[role="link"],[role="menuitem"],[role="tab"],[role="checkbox"],input[type="submit"],input[type="button"]')) {
			const name = calledBy(el);
			const lower = name.toLowerCase();
			if (lower !== q && lower.includes(q) && !names.includes(name) && el.getBoundingClientRect().width > 0 && !whyUnusable(el, sends)) names.push(name);
		}
		return names.sort((a, b) => Number(b.toLowerCase().startsWith(q)) - Number(a.toLowerCase().startsWith(q))).slice(0, 5);
	};
`;

/** The same as a script of its own, over the page. */
export const longerNamesScript = (words: string): string =>
  `(() => {${PRESSABLE_HELPERS}${USABLE_HELPERS}${LONGER_NAMES} return longerNames([document], ${JSON.stringify(words)}); })()`;

/** What the agent is told when the control called exactly that cannot be pressed. */
export function exactUnusable(words: string, why: string, longer: unknown): string {
  const names = (Array.isArray(longer) ? longer : []).map((name) => `"${sanitizeText(String(name)).slice(0, 120)}"`);
  return `Nothing was pressed: there is a control called "${sanitizeText(words)}", but it cannot be pressed: ${why}.` +
    (names.length > 0 ? ` These have the words in a longer name: ${names.join(", ")}. If one of them is meant, press it by its whole name.` : "");
}

/** Ends the line of a click by words: what was taken, when that is not plain from the words. */
export function takenFor(words: string, name: string | undefined, count = 1): string {
  const called = name !== undefined && !wordForms(words)[0].test(name) ? ` — its name is "${sanitizeText(name.length > 120 ? `${name.slice(0, 119)}…` : name)}"` : "";
  return called + (count > 1 ? ` — matched ${count} elements for "${words}", clicked the first visible — use a ref to target a specific one` : "");
}

const quoted = (names: readonly string[]): string => names.map((name) => `"${sanitizeText(name).slice(0, 120)}"`).join(", ");

const CHOOSE = "If one of them is meant, press it by its whole name or its number.";

/** Why the controls called `names` are only a guess at what `words` mean, for the
 *  agent; "" when they are not. */
export function unsureOf(words: string, names: readonly string[]): string {
  const others = names.filter((name) => name !== "");
  if (asksAboutAnother() || others.length === 0 || others.some((name) => sameName(name, words))) return "";
  if (others.length === 1 && sameButMarked(words, others[0])) return "";
  return guessed(words, others);
}

/** What the agent is told instead. */
export const guessed = (words: string, others: readonly string[]): string =>
  `Nothing was pressed: no control is called "${sanitizeText(words)}" now. What has the words is called ${quoted(others)}. ${CHOOSE}`;

/** The same, for whoever would press or judge what was found. */
export function mustBeSure(words: string, names: readonly string[] | undefined): void {
  const unsure = unsureOf(words, names ?? []);
  if (unsure) throw new NotPressed("unusable", unsure);
}
