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
 * "Delete all" is not what "Delete" meant, and the answer names what is there, with
 * its number. A counter or a mark beside the words says no more ("Checkout (2)"), nor
 * does another text of the same tile, but on a button that commits to something.
 * The answer says what the control taken is called when that is not the
 * words, and how many there were.
 */
import { FACTS_HELPERS, type ControlFacts } from "./control-facts.js";
import { listedAs, sanitizeText } from "./observation-format.js";
import type { DurableRef } from "./observation-types.js";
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
	// The texts a control is laid out in: a title and what stands under it are two, and
	// so are a label and its counter or its key; "Delete <b>all</b>" is one.
	const textsIn = (control) => {
		const texts = [], displayOf = (e) => getComputedStyle(e).display;
		let last = null;
		const walk = (parent) => { for (const n of parent.childNodes || []) {
			if (n.nodeType === 1) { if (n.tagName === "BR") last = null; walk(n); continue; }
			if (n.nodeType !== 3) continue;
			if (!n.nodeValue.trim()) { if (last) texts[texts.length - 1] += " "; continue; }
			let block = parent;
			const alone = block !== control && (/^[\\d.,+ ]+$/.test(block.textContent.trim()) || block.closest("kbd"));
			while (block !== control && /^(?:inline|$)/.test(displayOf(block))) block = block.parentElement;
			const part = alone || /flex|grid/.test(displayOf(block)) ? n : block;
			if (part === last) texts[texts.length - 1] += n.nodeValue; else texts.push(n.nodeValue);
			last = part;
		} };
		walk(control);
		return texts;
	};
	// What the words are held against: the control's label, all it shows, or, but for a
	// button that commits to something (whole), any one of its texts.
	const heldBy = (el, words, whole) => {
		const flat = (s) => (s || "").replace(/\\s+/g, " ").trim(), control = pressable(el) || el;
		return [control.textContent, ...(whole ? [] : textsIn(control))].map(flat).find((s) => s.toLowerCase() === words) || calledBy(control);
	};
`;

/** The driver hands elements only to a function; this one's source is text, as every page script here is.
 *  `usableOnly`: a control that cannot be pressed as it is does not count. `words`: flat and in small letters. */
export const pickByText = new Function("els", "of", `
	const { usableOnly, words: meant, whole } = of;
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
	const drawnFree = inFront.length > 0 ? inFront : controls;
	const exact = drawnFree.filter((el) => heldBy(el, meant, whole).toLowerCase() === meant);
	const free = exact.length > 0 ? exact : drawnFree;
	const el = free[0] || drawn[0];
	if (!el) return { at: -1, control: false, name: "", count: 0 };
	return { at: els.indexOf(el), control: controls.length > 0, name: calledBy(pressable(el) || el), count: new Set(controls.length ? controls.map(pressable) : drawn).size, names: [...new Set(free.map((el) => heldBy(el, meant, whole)))].slice(0, 6), taken: controls.length > 0 ? { ...factsOf(pressable(el)), pressed: pressedControls(el) } : undefined };
`) as (els: unknown, of: { usableOnly: boolean; words: string; whole: boolean }) => TextPick;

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

/** The one usable control these words are the whole name of, as the list writes it; or
 *  that the list shows cut to exactly these words, when no other begins with them. The
 *  words themselves are never cut: what they say past the cut tells two apart. */
export function listedOnceAs(refs: readonly DurableRef[], words: string): DurableRef | undefined {
  const flat = (name: string): string => sanitizeText(name).replace(/\s+/g, " ").trim().toLowerCase(), meant = flat(words);
  const wholeOf = (ref: DurableRef): string | undefined => (ref.nameCut ? ref.wholeName : ref.name);
  const whole = refs.filter((ref) => flat(wholeOf(ref) ?? "") === meant);
  const begin = refs.filter((ref) => flat(wholeOf(ref) ?? ref.name).startsWith(meant));
  // Two that are cut to the same words are one in the list, which says how many there are.
  const found = whole.length > 0 ? whole : begin.filter((ref) => sameName(listedAs(ref.name), meant) && (ref.alike ?? 1) < 2);
  return found.length === 1 && (whole.length > 0 || begin.length === 1) && !found[0].unusable ? found[0] : undefined;
}

type Listed = ReadonlyArray<Pick<DurableRef, "id" | "name">>;
/** The names, each with the number it has in the list, which always finds it: a name
 *  as it is said here may be cut. */
const quoted = (names: readonly string[], refs: Listed): string => names.map((name) => {
  const listed = refs.filter((ref) => sameName(listedAs(ref.name), listedAs(name)));
  return `${listed.map(({ id }) => `[${id}] `).join("")}"${sanitizeText(name).slice(0, 120)}"`;
}).join(", ");

/** What the agent is told when the control called exactly that cannot be pressed. */
export function exactUnusable(words: string, why: string, longer: unknown, refs: Listed = []): string {
  const names = (Array.isArray(longer) ? longer : []).map(String);
  return `Nothing was pressed: there is a control called "${sanitizeText(words)}", but it cannot be pressed: ${why}.` +
    (names.length > 0 ? ` These have the words in a longer name: ${quoted(names, refs)}. If one of them is meant, press it by its whole name.` : "");
}

/** Ends the line of a click by words: what was taken, when that is not plain from the words. */
export function takenFor(words: string, name: string | undefined, count = 1): string {
  const called = name !== undefined && !wordForms(words)[0].test(name) ? ` — its name is "${sanitizeText(name.length > 120 ? `${name.slice(0, 119)}…` : name)}"` : "";
  return called + (count > 1 ? ` — matched ${count} elements for "${words}", clicked the first visible — use a ref to target a specific one` : "");
}

/** Why the controls called `names` are only a guess at what `words` mean, for the
 *  agent; "" when they are not. */
export function unsureOf(words: string, names: readonly string[], refs: Listed = []): string {
  const others = names.filter((name) => name !== "");
  if (asksAboutAnother() || others.length === 0 || others.some((name) => sameName(name, words))) return "";
  if (others.length === 1 && sameButMarked(words, others[0])) return "";
  return guessed(words, others, refs);
}

const MOST_NAMED = 10;
/** What the agent is told instead. */
export const guessed = (words: string, others: readonly string[], refs: Listed): string =>
  `Nothing was pressed: no control is called "${sanitizeText(words)}" now. What has the words is called ${quoted(others.slice(0, MOST_NAMED), refs)}${others.length > MOST_NAMED ? `, and ${others.length - MOST_NAMED} more` : ""}. If one of them is meant, press it by its whole name or its number.`;

/** The same, for whoever would press or judge what was found. */
export function mustBeSure(words: string, names: readonly string[] | undefined, refs: Listed = []): void {
  const unsure = unsureOf(words, names ?? [], refs);
  if (unsure) throw new NotPressed("guess", unsure);
}
