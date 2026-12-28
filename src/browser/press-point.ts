/**
 * What a click at a point would press. A click sent by coordinates goes to
 * whatever is drawn there: with a "Subscribe now" lying exactly over "Place your
 * order", it subscribes. So before one is sent the page is asked what lies at the
 * point, and it is sent only when that is the control, something inside it, its
 * own label, or an element the control lies in that holds no other control (a
 * drawn checkbox over the real one). Otherwise nothing is pressed, and the
 * answer names what covers the control.
 *
 * Page scripts are source text here: a function's own source is not what was
 * written once a build step has been over it.
 */
import type { Locator } from "playwright";
import { LINK_LEAVES } from "./link-leaves.js";
import type { DurableRef } from "./observation-types.js";

/** `deepHit`, `relatedHit` and `describe`, for a script that runs in the page. */
export const HIT_HELPERS = LINK_LEAVES + String.raw`
	const CONTROLS = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [onclick], [contenteditable=""], [contenteditable="true"], ' +
		['button', 'link', 'menuitem', 'tab', 'option', 'checkbox', 'radio', 'switch', 'textbox', 'combobox'].map((r) => '[role="' + r + '"]').join(', ');
	const hostAround = (n) => { const root = n.getRootNode && n.getRootNode(); return (root && root.host) || null; };
	// The innermost element at a point of a document, inside open shadow roots too.
	const deepHit = (doc, x, y) => {
		let hit = doc.elementFromPoint(x, y);
		while (hit && hit.shadowRoot && hit.shadowRoot.elementFromPoint) {
			const inner = hit.shadowRoot.elementFromPoint(x, y);
			if (!inner || inner === hit) break;
			hit = inner;
		}
		return hit;
	};
	const holdsAnother = (region, el) => {
		for (const n of region.querySelectorAll ? region.querySelectorAll("*") : []) {
			if (n === el || (el.contains && el.contains(n))) continue;
			if (n.matches(CONTROLS) && n.getClientRects().length > 0) return true;
			if (n.shadowRoot && holdsAnother(n.shadowRoot, el)) return true;
		}
		return false;
	};
	// Would a click that lands on hit press el, and nothing else?
	const relatedHit = (el, hit) => {
		if (!hit) return false;
		for (let n = hit; n; n = hostAround(n)) if (n === el || (el.contains && el.contains(n))) return true;
		const label = hit.closest ? hit.closest("label") : null;
		if (label && (label.control === el || (!!el.id && label.getAttribute("for") === el.id))) {
			const own = hit.closest(CONTROLS);
			if (!own || own.contains(label)) return true;
		}
		// Around the control: a card's own link or handler would take the click, and the control none.
		const pressesItself = () => !!hit.closest('a[href], button, summary, [role="link"], [role="button"]') || handledAround(hit);
		for (let n = el; n; n = hostAround(n)) if (hit.contains && hit.contains(n)) return !pressesItself() && !holdsAnother(hit, el);
		return false;
	};
	// Name what lies there: "covered" alone sent the model blaming the site.
	const describe = (n) => {
		if (!n) return "nothing";
		let d = (n.tagName || "?").toLowerCase();
		if (n.id) d += "#" + n.id;
		else if (typeof n.className === "string" && n.className.trim()) d += "." + n.className.trim().split(/\s+/)[0];
		return d;
	};
`;

/** Where a click presses an element, in the main page's viewport (CSS px), or what lies there instead. */
export type PressPoint = { x: number; y: number } | { by: string };

/** The middle of `el`, looked at from its own document and from every document around it. */
export const PRESS_POINT_SRC = `(el) => {
${HIT_HELPERS}
	const middle = () => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, empty: !(r.width > 0 && r.height > 0) }; };
	let at = middle();
	let hit = at.empty ? null : deepHit(el.ownerDocument, at.x, at.y);
	if (!hit && !at.empty && el.scrollIntoView) {
		el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
		at = middle();
		hit = deepHit(el.ownerDocument, at.x, at.y);
	}
	if (!relatedHit(el, hit)) return { by: describe(hit) };
	let x = at.x, y = at.y;
	let win = el.ownerDocument.defaultView;
	for (;;) {
		let frame = null;
		try { frame = win && win.frameElement; } catch { return { by: "a frame of another site" }; }
		if (!frame) return { x, y };
		const f = frame.getBoundingClientRect();
		x += f.left + (frame.clientLeft || 0); y += f.top + (frame.clientTop || 0);
		const over = deepHit(frame.ownerDocument, x, y);
		if (over !== frame) return { by: describe(over) };
		win = frame.ownerDocument.defaultView;
	}
}`;

/** The driver hands an element only to a function; this one's source is the text above. */
const pressPoint = new Function("el", `return (${PRESS_POINT_SRC})(el);`) as (el: unknown) => PressPoint;

const READ_TIMEOUT_MS = 1_000;

/** The same for a control external Chrome found; null when the page cannot say. */
export async function pressPointOf(control: Locator): Promise<PressPoint | null> {
  try { return await control.evaluate(pressPoint, undefined, { timeout: READ_TIMEOUT_MS }); } catch { return null; /* gone, or the page is moving on */ }
}

/** `(els, ref, alone)`: which of `els` stands at the ref's address, else holds the
 *  point it was drawn at; -1 when neither says. `alone`: they were found by the
 *  address, and one is enough. */
export const OWN_SRC = `(els, ref, alone) => {
	const doc = els[0].ownerDocument;
	const addressed = [];
	try {
		const found = doc.evaluate(ref.xpath, doc, null, 7, null);
		for (let i = 0; i < found.snapshotLength; i++) addressed.push(found.snapshotItem(i));
	} catch { /* no address this page can read */ }
	if (addressed.length === 1 && els.includes(addressed[0])) return els.indexOf(addressed[0]);
	if (els.length === 1 && !alone) return 0;
	const frame = doc.defaultView && doc.defaultView.frameElement;
	const f = frame ? frame.getBoundingClientRect() : { left: 0, top: 0 };
	const x = ref.rect.x - f.left, y = ref.rect.y - f.top;
	const there = els.filter((el) => { const r = el.getBoundingClientRect(); return x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height; });
	return there.length === 1 ? els.indexOf(there[0]) : -1;
}`;
const ownOf = new Function("els", "of", `return (${OWN_SRC})(els, of.ref, of.alone);`) as (els: unknown, of: { ref: Pick<DurableRef, "xpath" | "rect">; alone: boolean }) => number;

/** The ref's own control, for a click at its point. `called`: what was found by
 *  its identifiers and by its exact name, best first. Several may share a name,
 *  so the first of them is not it; null when it cannot be told which is. */
export async function ownControl(ref: DurableRef, called: Locator[], address: Locator): Promise<Locator | null> {
  const of = { ref: { xpath: ref.xpath, rect: ref.rect }, alone: false };
  let any = false;
  for (const found of called) {
    if ((await found.count()) === 0) continue;
    any = true;
    const at = await found.evaluateAll(ownOf, of);
    if (at >= 0) return found.nth(at);
  }
  if (any || !ref.xpath || (await address.count()) === 0) return null;
  const at = await address.evaluateAll(ownOf, { ...of, alone: true });
  return at >= 0 ? address.nth(at) : null;
}
