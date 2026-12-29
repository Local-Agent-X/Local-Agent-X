/**
 * Which control a click by CSS selector would press, without pressing it. Each
 * backend resolves the selector with the engine its own click uses: external
 * Chrome with Playwright's, the in-app view with selector-compat.ts. The rest,
 * what the click lands on and what that is called, is one script run in the page.
 */
import type { Page } from "playwright";
import { selectorQuery, selectorTextHint } from "./selector-compat.js";
import { FACTS_HELPERS, type ControlFacts } from "./control-facts.js";
import { checkTaken, pressIsJudged } from "./single-press.js";

export interface SelectorControl {
  tag: string;
  type: string;
  role: string;
  /** Without letters, or "", for a control with no name to read. */
  name: string;
  /** The language the control's own document declares; "" when none. */
  lang: string;
  /** A link that only goes to another page (link-leaves.ts). */
  leaves?: boolean;
  wholeName?: string;
  ids?: ControlFacts["ids"];
  mark?: string;
  /** All its words, where the name is cut. */
  said?: string;
  /** What the press will be read to land on (control-facts.ts). */
  pressed?: ControlFacts[];
}

/** The control; `{ text }` when the click would fall back to the selector's own
 *  words; null when the page cannot say. */
export type SelectorAnswer = SelectorControl | { text: string } | null;

/**
 * What a click at the middle of `hit` presses: the control it sits in, else the
 * control drawn at that point inside it, else (for a label) its field, else the
 * element itself. An element that is no control goes by its own text when that
 * is short; longer text is a region's, not a name, and says nothing (null). One
 * with no letters (a +, an icon, a sum) goes by the clickable region it is part
 * of, and is a control without a name when it is part of none. A control's name is
 * the one the snapshot and the look at the press give it (control-facts.ts).
 *
 * Source text, like every page script here: a function's own source is not what
 * was written once a build step has been over it (keepNames wraps the functions
 * inside it in a helper the page does not have).
 */
const LANDING_CONTROL = `(hit) => {
	const SHORT = 120;
${FACTS_HELPERS}
	const CONTROL = 'button, a, input, select, textarea, summary, ' +
		['button', 'link', 'menuitem', 'tab', 'option', 'checkbox', 'radio', 'switch'].map((r) => '[role="' + r + '"]').join(', ');
	const at = (el, name) => el.getAttribute(name) || '';
	const styleOf = (el) => el.ownerDocument.defaultView.getComputedStyle(el);
	const textOf = (el) => (el.textContent || '').replace(/\\s+/g, ' ').trim();
	const around = (from) => {
		for (let el = from; el; el = el.getRootNode().host) {
			const control = el.closest(CONTROL);
			if (control) return control;
		}
		return null;
	};
	const box = hit.getBoundingClientRect();
	const x = box.left + box.width / 2, y = box.top + box.height / 2;
	const drawnAtPoint = (root) => {
		let found = null;
		for (const el of root.querySelectorAll('*')) {
			if (el.shadowRoot) found = drawnAtPoint(el.shadowRoot) || found;
			if (!el.matches(CONTROL)) continue;
			const r = el.getBoundingClientRect();
			if (r.width <= 0 || r.height <= 0 || x < r.left || x > r.left + r.width || y < r.top || y > r.top + r.height) continue;
			const style = styleOf(el);
			if (style.visibility === 'hidden' || style.pointerEvents === 'none') continue;
			found = el;
		}
		return found;
	};
	const label = hit.closest('label');
	const control = around(hit) || (hit.shadowRoot && drawnAtPoint(hit.shadowRoot)) || drawnAtPoint(hit) || (label && label.control) || null;

	const el = control || hit;
	const doc = el.ownerDocument;
	const field = /^(?:INPUT|SELECT|TEXTAREA)$/.test(el.tagName);
	const named = at(el, 'aria-labelledby').split(/\\s+/).map((id) => { const by = id && doc.getElementById(id); return by ? textOf(by) : ''; }).join(' ');
	const images = field ? '' : [...el.querySelectorAll('img[alt]')].map((img) => at(img, 'alt')).join(' ');
	let name = [at(el, 'aria-label'), named, field ? at(el, 'value') || at(el, 'alt') : textOf(el), at(el, 'title'), images].map((s) => s.trim()).find((s) => s !== '') || '';
	if (!control && !/\\p{L}/u.test(name) && !el.hasAttribute('onclick')) {
		// The region that takes the click: an onclick, or a pointer it inherits.
		let region = el.closest('[onclick]');
		for (let up = el.parentElement; !region && up && styleOf(up).cursor === 'pointer'; up = up.parentElement) {
			if (!up.parentElement || styleOf(up.parentElement).cursor !== 'pointer') region = up;
		}
		if (region) name = textOf(region);
	}
	if (!control && name.length > SHORT) return null;
	const root = doc.querySelector(':root');
	const said = name.length <= 400 ? name : name.slice(0, 200) + ' … ' + name.slice(-200);
	const facts = control ? factsOf(control) : null;
	const called = facts ? facts.name : said;
	return {
		tag: el.tagName, type: String(el.type || ''), role: el.isContentEditable ? 'textbox' : at(el, 'role'),
		name: called, lang: root ? at(root, 'lang').slice(0, 35) : '', leaves: linkLeaves(el), pressed: pressedControls(el),
		...(facts ? { wholeName: facts.wholeName, ids: facts.ids, mark: facts.mark } : {}), ...(said !== called ? { said } : {}),
	};
}`;

/** In the in-app view; `run` executes a script in the page. */
export async function controlAtSelector(run: (script: string) => Promise<unknown>, selector: string): Promise<SelectorAnswer> {
  try {
    const found = await run(`(() => {
	const hit = ${selectorQuery(selector)};
	if (!hit) return "missing";
	return hit.bad ? null : (${LANDING_CONTROL})(hit);
})()`);
    if (found !== "missing") return found as SelectorControl | null;
    const words = selectorTextHint(selector);
    return words ? { text: words } : null;
  } catch { return null; /* the page is moving on: it cannot say */ }
}

/** The driver hands an element only to a function; this one's source is the text above. */
const landingControl = new Function("hit", `return (${LANDING_CONTROL})(hit);`) as (el: unknown) => SelectorControl | null;

/** How long a selector that matches may take to be read. */
const READ_TIMEOUT_MS = 2_000;

/** In external Chrome. A click by selector presses the first match. */
export async function controlAtLocator(page: Page, selector: string): Promise<SelectorAnswer> {
  try {
    const matches = page.locator(selector);
    if ((await matches.count()) === 0) return null;
    return await matches.first().evaluate(landingControl, undefined, { timeout: READ_TIMEOUT_MS });
  } catch { return null; /* no engine reads the selector, or the page is moving on */ }
}

/** The control, as whoever judges a press reads one. */
export const factsOfSelected = ({ name, tag, type, role, lang, leaves, wholeName, ids, mark, said, pressed }: SelectorControl): ControlFacts =>
  ({ name, tag, type, role, lang, leaves, wholeName, ids, mark, said, pressed });

/** Right before a click by selector: whether the control it finds now may be
 *  pressed (single-press.ts `checkTaken`). A selector the click goes by the words
 *  of is checked where the words are. */
export async function checkTakenAt(read: () => Promise<SelectorAnswer>): Promise<void> {
  if (!pressIsJudged()) return;
  const control = await read();
  if (!control || !("text" in control)) checkTaken(control ? factsOfSelected(control) : undefined);
}
