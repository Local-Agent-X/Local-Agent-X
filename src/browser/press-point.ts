/**
 * What a click at a point would press. A click sent by coordinates goes to
 * whatever is drawn there: with a "Subscribe now" lying exactly over "Place your
 * order", it subscribes. So before one is sent the page is asked what lies at the
 * point, and it is sent only when that is the control, something inside it, its
 * own label, or, for a box to tick or type in, an element it lies in that holds
 * no other control (a drawn checkbox over the real one). Otherwise nothing is pressed, and the
 * answer names what covers the control.
 *
 * Page scripts are source text here: a function's own source is not what was
 * written once a build step has been over it.
 */
import { LINK_LEAVES } from "./link-leaves.js";
import type { Control } from "./ref-control.js";

/** `deepHit`, `relatedHit`, `describe`, `boxOf`, `outOf` and `into`, for a script that runs in the page. */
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
		// A press beside a button or a link is none: only a box to tick or type in is drawn over by what it lies in.
		if (!(el.matches && el.matches('input, select, textarea, [role="checkbox"], [role="radio"], [role="switch"], [role="textbox"], [role="combobox"]'))) return false;
		for (let n = el; n; n = hostAround(n)) if (hit.contains && hit.contains(n)) return !pressesItself() && !holdsAnother(hit, el);
		return false;
	};
	// Where a click aims at: the box, or of words that run over several lines the longest one's.
	const boxOf = (el) => {
		const lines = el.getClientRects ? [...el.getClientRects()] : [];
		return lines.length > 1 && getComputedStyle(el).display === "inline" ? lines.reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a)) : el.getBoundingClientRect();
	};
	// How a frame draws its page: past its border and padding, and larger or smaller
	// than it is laid out. Null when it, or what it lies in, is turned or mirrored.
	const drawnBy = (frame) => {
		const css = typeof getComputedStyle === "function" ? getComputedStyle : () => ({});
		for (let n = frame; n && n.nodeType === 1; n = n.parentElement || hostAround(n)) {
			const s = css(n), m = /^matrix\(([^)]*)\)$/.exec(s.transform || "");
			const [a, b, c, d] = m ? m[1].split(",").map(Number) : [1, 0, 0, 1];
			if (/^matrix3d/.test(s.transform || "") || Math.abs(b) > 1e-6 || Math.abs(c) > 1e-6 || a <= 0 || d <= 0) return null;
			if (s.rotate && s.rotate !== "none") return null;
		}
		const r = frame.getBoundingClientRect(), s = css(frame);
		return { left: r.left, top: r.top, sx: (frame.offsetWidth && r.width / frame.offsetWidth) || 1, sy: (frame.offsetHeight && r.height / frame.offsetHeight) || 1,
			dx: (frame.clientLeft || 0) + (parseFloat(s.paddingLeft) || 0), dy: (frame.clientTop || 0) + (parseFloat(s.paddingTop) || 0) };
	};
	// A point of the frame's own page in the page around it, and the way back.
	const outOf = (frame, x, y) => { const f = drawnBy(frame); return f && { x: f.left + (f.dx + x) * f.sx, y: f.top + (f.dy + y) * f.sy }; };
	const into = (frame, x, y) => { const f = drawnBy(frame); return f && { x: (x - f.left) / f.sx - f.dx, y: (y - f.top) / f.sy - f.dy }; };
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
export type PressPoint = { x: number; y: number } | { by: string; gone?: boolean };

/** The middle of `el`, looked at from its own document and from every document around it. */
export const PRESS_POINT_SRC = `(el) => {
${HIT_HELPERS}
	const middle = () => { const r = boxOf(el); return { x: r.left + r.width / 2, y: r.top + r.height / 2, empty: !(r.width > 0 && r.height > 0) }; };
	if (el.isConnected === false) return { by: "", gone: true };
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
		const out = outOf(frame, x, y);
		if (!out) return { by: "a frame drawn at an angle" };
		({ x, y } = out);
		const over = deepHit(frame.ownerDocument, x, y);
		if (over !== frame) return { by: describe(over) };
		win = frame.ownerDocument.defaultView;
	}
}`;

/** The driver hands an element only to a function; this one's source is the text above. */
const pressPoint = new Function("el", `return (${PRESS_POINT_SRC})(el);`) as (el: unknown) => PressPoint;

const READ_TIMEOUT_MS = 1_000;

/** The same for a control external Chrome found; null when the page cannot say. */
export async function pressPointOf(control: Control): Promise<PressPoint | null> {
  const read = control.evaluate(pressPoint).catch(() => null); // gone, or the page is moving on
  return Promise.race([read, new Promise<null>((resolve) => { setTimeout(() => resolve(null), READ_TIMEOUT_MS).unref?.(); })]);
}

/** `(els, ref, alone)`: which of `els` stands at the ref's address, else holds the
 *  point it was drawn at; -1 when neither says. `alone`: they were found by the
 *  address, and one is enough. */
export const OWN_SRC = `(els, ref, alone) => {
	const doc = els[0].ownerDocument || document;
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
