/**
 * What is said of the control a press takes: the same name the snapshot lists it
 * by, and the whole of that name when the list has cut it.
 *
 * It is read before a press, by whoever finds the control (a selector's,
 * selector-control.ts; words', text-match.ts and in-app-resolve-scripts.ts), and
 * again at the press, by the look at what lies under the mouse
 * (payment-page-script.ts). The two are compared (single-press.ts), so both go by
 * this one file: which element is the control (`pressedControls`) and what it is
 * called (`factsOf`). A second way to name one here would read as a page that
 * changed (test/browser-control-readers.test.ts).
 */
import { CANDIDATES_MAX, CLICKABLE_CANDIDATES, CLICKABLE_HELPERS, LISTED_CONTROLS } from "./extract-clickables.js";
import { NAME_HELPERS } from "./extract-name.js";
import { LINK_LEAVES } from "./link-leaves.js";
import type { DurableRef } from "./observation-types.js";
import { NotPressed } from "./single-press.js";

export type ControlFacts = Pick<DurableRef, "name" | "wholeName" | "leaves" | "ids" | "tag" | "type" | "role" | "frameUrl" | "mark" | "alike" | "row" | "nth" | "frameAt" | "shows"> & {
  /** The rows of all of its name in its document, where it was read from the page itself. */
  rows?: string[];
  /** The language its document declares, where it was read from the page itself. */
  lang?: string;
  /** What a press on it lands on, as the look at the press will say; empty when
   *  that is plain text. Absent for a ref, which is the control itself. */
  pressed?: ControlFacts[];
  /** Not what makes a press one on a control, but known by its name: an element
   *  that only takes focus, or the control that lies beside what is drawn for it. */
  weak?: "focus" | "beside";
  /** All its words, where the name is less than that. */
  said?: string;
};

/** Declares `factsOf(el)` and `pressedControls(hit)`. In-page source. */
export const FACTS_HELPERS = `
${NAME_HELPERS}
${CLICKABLE_HELPERS}
${LINK_LEAVES}
	const LISTED = ${JSON.stringify(LISTED_CONTROLS)};
	// Of several of its name in its document: how many, their rows, its own, and which it is of them.
	const amongAlike = (el, called) => {
		const root = el.getRootNode(), found = new Set(root.querySelectorAll(LISTED));
		let scanned = 0;
		for (const n of root.querySelectorAll(${JSON.stringify(CLICKABLE_CANDIDATES)})) {
			if (++scanned > ${CANDIDATES_MAX}) break;
			const target = clickableLooking(n, LISTED, TEST_ID_ATTRS);
			if (target) found.add(target);
		}
		const alike = [...found].filter((n) => {
			if (n === el) return true;
			if (!n.getClientRects().length) return false;
			const own = computeRole(n), styled = !own && !n.matches(LISTED);
			return own + '|' + shownName(listedName(n, own || (styled ? 'button' : ''), styled).name) === called;
		});
		if (alike.length < 2) return {};
		const rows = alike.slice(0, 200).map((n) => rowContext(n, true));
		return { alike: alike.length, row: rowContext(el, true), nth: alike.indexOf(el), rows };
	};
	const frameAt = (doc) => { try { return doc.defaultView.frameElement ? { frameAt: doc.URL } : {}; } catch (e) { return { frameAt: doc.URL }; } };
	const factsOf = (el) => {
		const own = computeRole(el);
		// As the list has it: only one that is not marked up as a control is "styled".
		const styled = !own && !el.matches(LISTED);
		const listed = listedName(el, own || (styled ? 'button' : ''), styled);
		const html = el.ownerDocument && el.ownerDocument.querySelector(':root');
		const name = shownName(listed.name);
		return {
			tag: el.tagName, type: String(el.type || ''), role: own, lang: ((html && html.getAttribute('lang')) || '').slice(0, 35),
			name, wholeName: listed.whole, shows: name ? showsOf(el, name) : undefined, leaves: linkLeaves(el), mark: name ? undefined : markOf(el),
			ids: { id: el.getAttribute('id') || undefined, name: el.getAttribute('name') || undefined },
			...frameAt(el.ownerDocument), ...(name ? amongAlike(el, own + '|' + name) : {}),
		};
	};
	// The control a press at hit takes: the nearest one marked up as such, a label
	// being one with its field; else the one the list would have for what is drawn
	// as clickable there. Empty for plain text.
	const pressedControls = (hit) => {
		const MARKED = LISTED.replace(/, \\[tabindex\\].*$/, '') + ', summary, label, [contenteditable=""]';
		const weak = [], over = (n) => { const root = n.getRootNode && n.getRootNode(); return n.parentElement || (root && root.host) || null; };
		const all = (found) => [...found.map(factsOf), ...weak.map(([n, weak]) => ({ ...factsOf(n), weak }))];
		let drawn = null;
		for (let n = hit, i = 0; n && i < 40 && !/^(?:BODY|HTML)$/.test(n.tagName); n = over(n), i++) {
			if (n.matches(MARKED)) {
				if (n.tagName === 'LABEL') return all(n.control ? [n.control, n] : [n]);
				const label = n.closest('label');
				return all(label && label.control === n ? [n, label] : [n]);
			}
			if (n.matches('[tabindex]:not([tabindex="-1"])')) weak.push([n, 'focus']);
			drawn = drawn || clickableLooking(n, LISTED, TEST_ID_ATTRS);
		}
		if (drawn) return all([drawn]);
		// The real control under a drawn one, where the press lands on what is drawn.
		const under = hit.querySelectorAll ? [...hit.querySelectorAll(MARKED)] : [];
		const beside = !under.length && hit.parentElement ? [...hit.parentElement.querySelectorAll(MARKED)] : under;
		if (beside.length === 1) weak.push([beside[0], 'beside']);
		return all([]);
	};
`;

const READ_MS = 6_000;

/** A read before a press: null when the page cannot say, or not in time. */
export async function readInTime(read: () => Promise<ControlFacts | null>): Promise<ControlFacts | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), READ_MS); });
  const orNothing = (e: unknown): null => {
    if (e instanceof NotPressed) throw e; // it can say, and nothing would be pressed
    return null; // moving on: it cannot say
  };
  try { return await Promise.race([read().catch(orNothing), late]); } finally { clearTimeout(timer); }
}
