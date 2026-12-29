/**
 * A2 resolution-chain scripts (isolated world) — pure STRING BUILDERS, split
 * from in-app-scripts.ts: resolutionScript and
 * textSearchScript, over the shared exact-match / occlusion / same-origin-frame
 * helpers in in-app-script-helpers.ts. The A1 selector scripts and
 * checkedScript stay in in-app-scripts.ts, the fill scripts (select + exact
 * identity) in in-app-fill-scripts.ts; the drivers (retry/hit-test-
 * fallthrough/real-input) stay in in-app-actions.ts.
 *
 * Same-origin IFRAME descent: extract.ts records iframe elements with
 * frameUrl (the iframe's src attribute, "" for srcdoc/about:blank) and rects
 * OFFSET into main-page coordinates — but until this module the resolution
 * chain queried only the top document, so Stripe/embedded-editor/consent-in-
 * iframe elements always fell through to the fragile coords path (or failed).
 * Now: a frame ref's role/text/xpath strategies search the frame documents
 * (src-matching frames first — CDP actions.resolveFrame parity), hit-test
 * with the FRAME's elementFromPoint at frame-local coords, and map results
 * back to main-page coords (browserInput dispatches in the view's own DIP
 * space). The frame offset is re-read AFTER scrollIntoView because scrolling
 * an iframe element scrolls ancestor documents too. Strategy descent is one
 * level deep, matching extract.ts collectRoots (the coords fallback follows
 * up to two nested hops); cross-origin frames are skipped. A frame candidate
 * whose final main-page point is outside the MAIN viewport (offscreen/
 * clipped/hidden iframes) or covered by a MAIN-document layer over the iframe
 * (modal/backdrop — invisible to the frame-local hit-test) is rejected —
 * never a dead-air or click-through-an-overlay click.
 *
 * Every script runs ONLY in the view's isolated world (1901, enforced in
 * desktop/src/server-bridge-browser.ts). Free identifiers are limited to
 * document / getComputedStyle / devicePixelRatio / visualViewport so the
 * contracts stay unit-testable against a fake DOM (in-app-observe.test.ts).
 */

import { commitsByName } from "./name-marks.js";
import type { DurableRef } from "./observation.js";
import { FRAME_HELPERS, OCCLUSION_HELPERS } from "./in-app-script-helpers.js";
import { FITTING_SRC } from "./ref-fit.js";
import { SEARCH_SRC, searchFacts } from "./ref-search.js";
import { FACTS_HELPERS } from "./control-facts.js";
import { LONGER_NAMES, PRESSABLE_HELPERS } from "./text-match.js";
import { USABLE_HELPERS } from "./usable.js";

/**
 * The in-page name-match accumulator, as a shared source string so the resolver
 * script and its regression test exercise the SAME matcher. It reads the SAME
 * identity sources the extractor derives a ref's name from (extract.ts
 * computeName) — critically the HTML `name` attribute and `title`, not just
 * aria-label/placeholder. Without the `name` source, AngularJS fields whose
 * only identity is name/id (e.g. `<input id=po-number name="PO NUMBER">` with
 * an empty accessible name) are observed as "PO NUMBER" yet match NOTHING here,
 * so role+name fails and fill dies with "all resolution strategies failed".
 */
export const ACC_MATCH_SRC = `(el) => {
	const at = (n) => (el && el.getAttribute && el.getAttribute(n)) || "";
	return (at("aria-label") + " " + at("placeholder") + " " + at("name") + " " + at("title")
		+ " " + ((el && el.value) || "") + " " + ((el && el.textContent) || "")).toLowerCase();
}`;

/**
 * True when one of the element's name sources IS `lname` (whitespace
 * collapsed, case-blind), not merely contains it. A ref named "Save" must
 * click the Save button before a "Choose saved key" tab that comes earlier in
 * the page: a substring match alone clicked the tab, and Expo's credential
 * dialog switched views instead of saving (2026-11-08). In-page source.
 */
export const ACC_EXACT_SRC = `(el, lname) => {
	if (!lname) return false;
	const at = (n) => (el && el.getAttribute && el.getAttribute(n)) || "";
	const norm = (t) => String(t || "").replace(/\\s+/g, " ").trim().toLowerCase();
	const names = [at("aria-label"), at("placeholder"), at("name"), at("title"), (el && el.value) || "", (el && el.textContent) || ""];
	for (const n of names) if (norm(n) === lname) return true;
	return false;
}`;

/**
 * The last strategy, a click at the point the snapshot recorded: accepted
 * only when what is there now proves to be the ref, never on position alone.
 * In-page source.
 */
const COORDS_STRATEGY_SRC = `({ p, roots, isRefs, vis, acc, ROLE_SEL, lname, env, describe, occluded }) => {
	// Stored cx/cy are MAIN-page coords (extract.ts offsets frame rects).
	// If the point lands on an iframe element, descend into its document at
	// frame-local coords so identity verification sees the REAL target, not
	// the frame element.
	let el = document.elementFromPoint(p.cx, p.cy);
	let lx = p.cx, ly = p.cy;
	for (let hops = 0; hops < 2 && el && (el.tagName === "IFRAME" || el.tagName === "FRAME"); hops++) {
		let idoc = null;
		try { idoc = el.contentDocument; } catch { /* cross-origin */ }
		// Only the ref's own frame, when the snapshot said which that is.
		if (!idoc || (p.frame && idoc !== roots[0].doc)) break;
		const fr = el.getBoundingClientRect();
		lx -= fr.left; ly -= fr.top;
		el = idoc.elementFromPoint(lx, ly);
	}
	if (!el) {
		// elementFromPoint returned null → the stored point is outside the
		// current viewport (page scrolled/re-laid-out since the observation).
		occluded.push("coords:offscreen(" + ((p.cx | 0)) + "," + ((p.cy | 0)) + ")");
		return null;
	}
	// Every earlier strategy (role+name, text, xpath) missed, so this
	// pixel is UNVERIFIED after a re-layout. Accept a blind coords click
	// ONLY on positive identity: the hit's role-matching container (known
	// role) or the hit itself (unknown/absent role) must be visible and be
	// called what the ref is (ref-fit.ts). No stored name, or another one →
	// reject. Over-reject re-snapshots (safe); a blind click on an unverified
	// hit lands on whatever unrelated control now sits at the point.
	const roleSel = p.role && ROLE_SEL[p.role];
	const idEl = roleSel ? (el.closest && el.closest(roleSel)) : el;
	if (lname && idEl && vis(idEl) && acc(idEl).includes(lname) && isRefs(idEl)) {
		const e = env();
		return { found: true, via: "coords", x: p.cx, y: p.cy, w: p.cw, h: p.ch, dpr: e.dpr, zoom: e.zoom,
			tag: el.tagName || "", type: ((el.getAttribute && el.getAttribute("type")) || "").toLowerCase(),
			editable: el.isContentEditable === true };
	}
	occluded.push("coords:" + describe(el) + " — element moved or was replaced, re-snapshot");
	return null;
}`;

/**
 * How a strategy's candidate becomes the chain's answer: scrolled into view,
 * re-measured, hit-tested in its own document and, for a frame, in the main
 * one, then reported as the point to act on, or recorded in `occluded` and
 * refused. In-page source declaring `finish`; it reads the script's `p`,
 * `occluded`, `env` and `describe` and the occlusion and frame helpers.
 */
const LAND_CANDIDATE_SRC = `	// p.mark: tag the element this chain settled on, so a caller that acts by
	// selector (the vault fill) reaches exactly it.
	const finish = (el, root, via, px, py) => {
		const res = finishCore(el, root, via, px, py);
		if (res && res.found && p.mark != null && el.setAttribute) el.setAttribute("data-lax-ref", String(p.mark));
		return res;
	};
	const finishCore = (el, root, via, px, py) => {
		// behavior:"instant" is load-bearing: with a page-level scroll-behavior:
		// smooth, scrollIntoView animates and the synchronous re-measure below
		// runs MID-FLIGHT — the hit-test lands on whatever is passing through
		// that point and every strategy false-positives as "occluded".
		if (el.scrollIntoView) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
		const r = el.getBoundingClientRect();
		let x = typeof px === "number" ? px : r.left + r.width / 2;
		let y = typeof py === "number" ? py : r.top + r.height / 2;
		let hit = root.doc.elementFromPoint(x, y);
		let through;
		if (!relatedHit(el, hit) && p.op === "click" && benignOverlap(hit, r, root.doc)) {
			// A cosmetic sibling took the centre, and a real click would land on
			// IT: move to a point of the target it leaves clear. Only when it
			// covers every probe is the centre clicked anyway, and the result
			// names what the click went through.
			const clear = clearPointIn(el, r, root.doc);
			if (clear) { x = clear.x; y = clear.y; hit = clear.hit; } else through = describe(hit);
		}
		// Frame offset AFTER the scroll — the iframe's rect moves with it.
		const o = frameOffset(root);
		// F1 guard: a frame candidate scrollIntoView could not bring into the
		// MAIN viewport (offscreen/clipped/hidden iframe) must fall through,
		// not report a "clicked" that landed in dead air.
		if (mainViewportMiss(root, x + o.dx, y + o.dy)) {
			occluded.push(via + ":offscreen-frame(" + ((x + o.dx) | 0) + "," + ((y + o.dy) | 0) + ")");
			return null;
		}
		// The frame-local hit-test above cannot see a MAIN-document layer over
		// the iframe (modal/backdrop/toast) — re-hit-test the final main-page
		// point in the main document and name the occluder on refusal.
		const cover = frameCover(root, x + o.dx, y + o.dy,
			{ left: r.left + o.dx, top: r.top + o.dy, width: r.width, height: r.height });
		if (!cover.ok) {
			occluded.push(via + ":covered-frame:" + describe(cover.hit));
			return null;
		}
		if (!through && !relatedHit(el, hit)) {
			occluded.push(via + ":" + describe(hit));
			return null;
		}
		const e = env();
		const res = { found: true, via, x: x + o.dx, y: y + o.dy, w: r.width, h: r.height, dpr: e.dpr, zoom: e.zoom,
			tag: el.tagName || "",
			type: ((el.getAttribute && el.getAttribute("type")) || "").toLowerCase(),
			editable: el.isContentEditable === true };
		if (through) res.through = through;
		return res;
	};`;

/**
 * The whole search for a ref's control in ONE round-trip: identifier → role and
 * name → tag and name → address → a longer name (ref-search.ts), in the ref's own
 * document, then the stored point (click only). Each candidate is scrolled into
 * view, re-measured, and hit-tested with its document's elementFromPoint; a
 * click whose centre a cosmetic sibling took moves to a clear point of the
 * candidate (OCCLUSION_HELPERS), and an occluded candidate is recorded in
 * `occluded`: no other control is clicked in its place. Returns
 * {found:true, via, key?, now?, x, y, w, h, dpr, zoom, tag, type, editable} (CSS
 * px, MAIN-page viewport-relative) or {found:false, occluded, unclear?,
 * frameGone?}.
 */
export function resolutionScript(ref: DurableRef, op: "click" | "fill", mark?: number | string, ticked?: { name: string; at: number }): string {
	const params = JSON.stringify({
		mark,
		...searchFacts(ref, ticked),
		cx: ref.rect.x,
		cy: ref.rect.y,
		cw: ref.rect.width,
		ch: ref.rect.height,
		op,
	});
	return `(() => {
	const p = ${params};
	const occluded = [];
	const lname = (p.name || "").toLowerCase();
	const fitting = ${FITTING_SRC};
${OCCLUSION_HELPERS}
${FRAME_HELPERS}
	const roots = rootsForRef(p);
	const env = () => ({
		dpr: (typeof devicePixelRatio === "number" && devicePixelRatio) || 1,
		zoom: (typeof visualViewport !== "undefined" && visualViewport && visualViewport.scale) || 1,
	});
	const vis = (el) => {
		if (!el || !el.getBoundingClientRect) return false;
		const r = el.getBoundingClientRect();
		if (r.width <= 0 || r.height <= 0) return false;
		const s = getComputedStyle(el);
		return s.visibility !== "hidden" && s.display !== "none";
	};
	const acc = ${ACC_MATCH_SRC};
	const ROLE_SEL = {
		button: 'button,[role="button"],input[type="button"],input[type="submit"],input[type="reset"]',
		link: 'a[href],[role="link"]',
		textbox: 'input,textarea,[role="textbox"],[contenteditable="true"],[contenteditable=""]',
		searchbox: 'input[type="search"],[role="searchbox"]',
		combobox: 'select,[role="combobox"]',
		checkbox: 'input[type="checkbox"],[role="checkbox"]',
		radio: 'input[type="radio"],[role="radio"]',
		menuitem: '[role="menuitem"]',
		tab: '[role="tab"]',
	};
	// Name the occluder — "occluded" alone sent the model blaming the site.
	const describe = (n) => {
		if (!n) return "nothing";
		let d = (n.tagName || "?").toLowerCase();
		if (n.id) d += "#" + n.id;
		else if (typeof n.className === "string" && n.className.trim()) d += "." + n.className.trim().split(/\\s+/)[0];
		return d;
	};
${LAND_CANDIDATE_SRC}
	if (roots.length === 0) return { found: false, occluded, frameGone: true };
	const searched = (${SEARCH_SRC})({ p, root: roots[0], offset: frameOffset(roots[0]), land: finish, fitting });
	if (!searched.none) return searched;
	if (searched.unclear) return { found: false, occluded, unclear: searched.unclear };
	if (p.op === "click" && p.cw > 0 && p.ch > 0) {
		const atPoint = ${COORDS_STRATEGY_SRC};
		const isRefs = (el) => fitting([el], p, { by: "role", sameTag: false }).same === true;
		const hit = atPoint({ p, roots, isRefs, vis, acc, ROLE_SEL, lname, env, describe, occluded });
		if (hit) return hit;
	}
	return { found: false, occluded, called: searched.called };
})()`;
}

/** Declares `remember(el)` and `putBack()`: a page that is only read is left where it was. */
const SCROLL_MEMORY = `
	// Where everything around a match stood before it was scrolled to.
	const stood = [];
	const remember = (el) => {
		for (let n = el; n; n = n.parentElement || n.getRootNode().host || (n.ownerDocument.defaultView || {}).frameElement) stood.push([n, n.scrollLeft, n.scrollTop]);
	};
	const putBack = () => { for (const [n, left, top] of stood.reverse()) if (n.scrollLeft !== left || n.scrollTop !== top) n.scrollTo({ left, top, behavior: "instant" }); };`;

/** Declares `best`: of the matches of the best kind, those that are called what the words say, if any. */
const bestPicks = (whole: boolean): string => `
	const nameOf = (pk) => heldBy(pk[1], q, ${whole});
	const alike = picks.filter((pk) => pk[0] === top);
	const called = top % USABLE >= 2 ? alike.filter((pk) => nameOf(pk).toLowerCase() === q) : [];
	const best = called.length ? called : alike;`;

/** Declares `names`: what the controls that fit equally well are called. */
const NAMES_THAT_FIT = `
	// Of controls of different names each is tried: what lies behind a dialog is no choice.
	const differ = top % USABLE >= 2 && new Set(best.map(nameOf)).size > 1;
	const names = differ ? [...new Set(best.filter((pk) => take([pk])).map(nameOf))].slice(0, 6) : best.slice(0, 1).map(nameOf);`;

/** clickByText search across the main document AND same-origin frames, in the
 *  order text-match.ts gives: a control called exactly that, one whose name
 *  begins with the words, one that has them, then any innermost visible element
 *  with the text. Occluded candidates are skipped, never blind-clicked, and only
 *  the best kind of match is tried. Returned x/y are MAIN-page coords.
 *  `readOnly`: says which control it would take, and leaves the page where it was. */
export function textSearchScript(text: string, readOnly = false): string {
	return `(() => {
	const flat = (s) => (s || "").replace(/\\s+/g, " ").trim().toLowerCase();
	const q = flat(${JSON.stringify(text)});
${PRESSABLE_HELPERS}
${USABLE_HELPERS}
${LONGER_NAMES}
${FACTS_HELPERS}
${OCCLUSION_HELPERS}
${FRAME_HELPERS}
	const roots = [{ doc: document, frameEl: null }].concat(sameOriginRoots());
	const CLICKABLE = 'a[href],button,[role="button"],[role="link"],[role="menuitem"],[role="tab"],[role="checkbox"],input[type="submit"],input[type="button"],label';
	const vis = (el) => {
		if (!el || !el.getBoundingClientRect) return false;
		const r = el.getBoundingClientRect();
		if (r.width <= 0 || r.height <= 0) return false;
		const s = getComputedStyle(el);
		return s.visibility !== "hidden" && s.display !== "none";
	};
	const leafText = (el) => flat(el.textContent);
	const innermost = (el) => { for (const c of el.children) if (flat(c.textContent).includes(q)) return false; return true; };
	const roleOf = (el) => ((el.getAttribute && el.getAttribute("role")) || ({ A: "link", BUTTON: "button" })[el.tagName] || "");
	const picks = [];
	// One that cannot be pressed as it is comes after all that can.
	const USABLE = 10;
	const why = (el) => whyUnusable(pressable(el) || el, true);
	const free = (el) => (why(el) ? 0 : USABLE);
	for (const root of roots) {
		for (const el of root.doc.querySelectorAll(CLICKABLE)) {
			if (!vis(el)) continue;
			const t = leafText(el);
			if (!t.includes(q)) continue;
			picks.push([(t === q ? 5 : t.startsWith(q) ? 3 : 2) + free(el), el, root]);
		}
	}
	if (!picks.some((pk) => pk[0] === 5 + USABLE)) {
		const marked = picks.length > 0;
		for (const root of roots) {
			for (const el of root.doc.querySelectorAll("*")) {
				if (!vis(el)) continue;
				const t = leafText(el);
				if (!t.includes(q) || !innermost(el)) continue;
				if (t === q && pressable(el)) picks.push([4 + free(el), el, root]); // drawn as a control, not marked up as one
				else if (!marked) picks.push([t === q ? 1 : 0, el, root]);
			}
		}
	}
	picks.sort((a, b) => b[0] - a[0]);
	// Called exactly that, and not to be pressed: no longer name is taken for it.
	const exact = picks.find((pk) => pk[0] % USABLE >= 4);
	if (exact && !picks.some((pk) => pk[0] >= 4 + USABLE)) return { found: false, unusable: why(exact[1]), longer: longerNames(roots.map((root) => root.doc), ${JSON.stringify(text)}, true) };
	// On a tie at the top score the DOM order carries no signal — prefer a
	// candidate already in its viewport so the click is predictable, and warn
	// the model the match was ambiguous so it can disambiguate with a ref.
	const top = picks.length ? picks[0][0] : -1;
	const tied = picks.filter((pk) => pk[0] === top).length;
	const inVp = (e, dd) => { const r = e.getBoundingClientRect(); const de = dd.documentElement; const vw = (de && de.clientWidth) || 1; const vh = (de && de.clientHeight) || 1; return r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw; };
	if (tied > 1) picks.sort((a, b) => (b[0] - a[0]) || ((inVp(b[1], b[2].doc) ? 1 : 0) - (inVp(a[1], a[2].doc) ? 1 : 0)));
	const takenOf = (el) => { const control = pressable(el); return control ? { ...factsOf(control), pressed: pressedControls(el) } : undefined; };
${SCROLL_MEMORY}
${bestPicks(commitsByName(text))}
	const take = (from) => { for (const pick of from) {
		const el = pick[1];
		const root = pick[2];
		// instant: a smooth-scrolling page would animate past the synchronous
		// re-measure below (same hazard as resolutionScript's finish()).
		if (${readOnly}) remember(el);
		if (el.scrollIntoView) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
		const r = el.getBoundingClientRect();
		let x = r.left + r.width / 2, y = r.top + r.height / 2;
		const hit = root.doc.elementFromPoint(x, y);
		if (!relatedHit(el, hit)) {
			if (!benignOverlap(hit, r, root.doc)) continue;
			// A cosmetic sibling took the centre and would take the click: use a
			// point of the target it leaves clear when there is one.
			const clear = clearPointIn(el, r, root.doc);
			if (clear) { x = clear.x; y = clear.y; }
		}
		const o = frameOffset(root); // AFTER the scroll — the frame rect moves with it
		if (mainViewportMiss(root, x + o.dx, y + o.dy)) continue; // offscreen frame — never a dead-air click
		// A main-document overlay above the iframe is invisible to the
		// frame-local hit-test — skip the candidate, same as in-frame occlusion.
		if (!frameCover(root, x + o.dx, y + o.dy,
			{ left: r.left + o.dx, top: r.top + o.dy, width: r.width, height: r.height }).ok) continue;
		const res = { found: true, role: roleOf(el), name: calledBy(pressable(el) || el), taken: takenOf(el), x: x + o.dx, y: y + o.dy,
			dpr: (typeof devicePixelRatio === "number" && devicePixelRatio) || 1,
			zoom: (typeof visualViewport !== "undefined" && visualViewport && visualViewport.scale) || 1 };
		if (tied > 1) res.note = 'matched ' + tied + ' elements for "' + ${JSON.stringify(text)} + '", clicked the first visible — use a ref to target a specific one';
		return res;
	} return null; };
${NAMES_THAT_FIT}
	const res = take(best);
	if (res && top % USABLE >= 2) res.names = names;
	if (!${readOnly}) return res || { found: false };
	putBack();
	return { found: false, taken: res ? res.taken : undefined, names: res ? res.names : undefined };
})()`;
}

