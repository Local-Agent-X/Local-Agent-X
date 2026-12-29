/**
 * The in-app browser's search for a ref's control: every way to find it, in
 * order, over one document. In-page source; which of the elements found is the
 * ref's is FITTING_SRC's to say (ref-fit.ts). External Chrome's search, with the
 * engine's own locators, is ref-control.ts.
 */
import type { DurableRef } from "./observation-types.js";
import { EXACT_MATCH_SRC } from "./in-app-script-helpers.js";
import { approvedAsNamedOnly } from "./single-press.js";
import { kindSelector, refFacts, tagSelector } from "./ref-fit.js";

/** What the search is told; `cx`/`cy` are main-page coordinates. */
export function searchFacts(ref: DurableRef) {
  return { ...refFacts(ref), kindSel: kindSelector(ref.role), tagSel: tagSelector(ref.tag), frameUrl: ref.frameUrl, frame: ref.frame, asNamed: approvedAsNamedOnly() };
}

/**
 * `({ p, root, offset, land, fitting })` → what `land(el, root, via)` made of the control, or
 * `{ none: true, unclear }`. Once the control is known, a `land` that refuses it
 * (something covers it) is not made up for with another one.
 */
export const SEARCH_SRC = `({ p, root, offset, land, fitting }) => {
	const nearest = ${EXACT_MATCH_SRC};
	const all = (sel) => { try { return sel ? [...root.doc.querySelectorAll(sel)] : []; } catch { return []; } };
	let it = null, unclear = 0, keyed = false;
	const attempt = (els, way, via, sel, key) => {
		if (unclear || els.length === 0) return null;
		const fit = fitting(els, p, way);
		if (fit.unclear) { unclear = fit.unclear; return null; }
		const fits = fit.at.map((i) => els[i]).filter((el) => !it || el === it);
		if (fits.length === 0) return null;
		if (way.by === "key") keyed = true;
		const take = (el) => {
			if (fit.same) it = it || el;
			const hit = land(el, root, via);
			if (hit && fit.now !== undefined) Object.assign(hit, { now: fit.now, is: fit.is });
			return hit;
		};
		if (way.by === "key") return nearest([root], [{ via, sel, key }], (el) => fits.includes(el), take, p.rect.x - offset.dx, p.rect.y - offset.dy);
		return take(fits[0]);
	};
	const byRole = () => all(p.kindSel);
	const byAddress = () => {
		const els = [];
		try {
			const found = root.doc.evaluate(p.xpath, root.doc, null, 7, null);
			for (let i = 0; i < found.snapshotLength; i++) els.push(found.snapshotItem(i));
		} catch { /* stale, or no address */ }
		return els;
	};
	const byKeys = (changed) => {
		for (const k of p.exact) {
			const hit = attempt(all(k.sel), { by: "key", sole: k.sole, changed }, "exact", k.sel, k.key);
			if (hit) return hit;
		}
		return null;
	};
	const hit = byKeys(false)
		|| (p.name && (attempt(byRole(), { by: "role", sameTag: true }, "role")
			|| attempt(all(p.tagSel), { by: "tag" }, "text")
			|| attempt(byRole(), { by: "role", sameTag: false }, "role")))
		|| attempt(byAddress(), { by: "address" }, "xpath")
		// Called something else by now.
		|| (!p.asNamed && !it && (byKeys(true)
			|| (!keyed && (attempt(byAddress(), { by: "address", changed: true }, "xpath")
				|| (p.name && attempt([...new Set([...byRole(), ...all(p.tagSel)])], { by: "begins" }, "role"))))));
	return hit || { none: true, unclear, known: !!it };
}`;
