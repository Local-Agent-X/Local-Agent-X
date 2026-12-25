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

import type { DurableRef } from "./observation.js";
import { EXACT_MATCH_HELPER, FRAME_HELPERS, OCCLUSION_HELPERS } from "./in-app-script-helpers.js";
import { stableSelectors } from "./stable-ids.js";
import { ROW_HELPERS, rowOfName } from "./ref-row.js";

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
 * The role+name and visible-text strategies of the resolution chain, as one
 * in-page function: each runs twice, first for an element whose name IS the
 * ref's name, then for one whose name merely contains it (ACC_EXACT_SRC says
 * why). Returns the first candidate `finish` accepts, or null. In-page source.
 */
const NAME_STRATEGIES_SRC = `({ p, roots, vis, finish, acc, accExact, ROLE_SEL, lname, lnameNorm }) => {
	const firstHit = (selector, named, via, skip) => {
		for (const root of roots) {
			for (const el of root.doc.querySelectorAll(selector)) {
				if (!vis(el) || !named(el) || (skip && skip(el))) continue;
				const hit = finish(el, root, via);
				if (hit) return hit;
				break; // this root's first candidate failed its hit-test: try the next root
			}
		}
		return null;
	};
	if (p.role && p.name && ROLE_SEL[p.role]) {
		for (const named of [(el) => accExact(el, lnameNorm), (el) => acc(el).includes(lname)]) {
			const hit = firstHit(ROLE_SEL[p.role], named, "role");
			if (hit) return hit;
		}
	}
	if (p.op === "click" && p.name) {
		// A container whose child also carries the name is not the target: the child is.
		const hasNamedChild = (el) => [...el.children].some((c) => (c.textContent || "").toLowerCase().includes(lname));
		const textPasses = [
			(el) => (el.textContent || "").replace(/\\s+/g, " ").trim().toLowerCase() === lnameNorm,
			(el) => (el.textContent || "").toLowerCase().includes(lname),
		];
		for (const named of textPasses) {
			const hit = firstHit("a,button,[role],label,summary,span,div,li,td,th", named, "text", hasNamedChild);
			if (hit) return hit;
		}
	}
	return null;
}`;

/**
 * The last strategy, a click at the point the snapshot recorded: accepted
 * only when what is there now proves to be the ref, never on position alone.
 * In-page source.
 */
const COORDS_STRATEGY_SRC = `({ p, vis, acc, ROLE_SEL, lname, env, describe, occluded }) => {
	// Stored cx/cy are MAIN-page coords (extract.ts offsets frame rects).
	// If the point lands on an iframe element, descend into its document at
	// frame-local coords so identity verification sees the REAL target, not
	// the frame element.
	let el = document.elementFromPoint(p.cx, p.cy);
	let lx = p.cx, ly = p.cy;
	for (let hops = 0; hops < 2 && el && (el.tagName === "IFRAME" || el.tagName === "FRAME"); hops++) {
		let idoc = null;
		try { idoc = el.contentDocument; } catch { /* cross-origin */ }
		if (!idoc) break;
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
	// ONLY on positive identity: the stored name must actually appear on
	// the hit's role-matching container (known role) or the hit itself
	// (unknown/absent role), and that element must be visible. No stored
	// name, or the name isn't there → reject. Over-reject re-snapshots
	// (safe); a blind click on an unverified hit lands on whatever
	// unrelated control now sits at the point. (Residual: a container
	// whose HIDDEN subtree text contains the generic name as a substring
	// can still over-accept — narrow, name-anchored; see LIVE-VERIFY.)
	const roleSel = p.role && ROLE_SEL[p.role];
	const idEl = roleSel ? (el.closest && el.closest(roleSel)) : el;
	if (lname && idEl && vis(idEl) && acc(idEl).includes(lname)) {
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
 * The whole ref resolution chain in ONE round-trip: EXACT stable identifier →
 * role+name → visible text (click only) → XPath → stored coords (click only),
 * each strategy searching the ref's frame roots (main document for main-frame
 * refs). Each candidate is scrolled into view, re-measured, and hit-tested with
 * its document's elementFromPoint; a click whose centre a cosmetic sibling
 * took moves to a clear point of the candidate (OCCLUSION_HELPERS), and an
 * occluded candidate is recorded in `occluded` and the chain falls through
 * instead of blind-clicking. Returns
 * {found:true, via, key?, x, y, w, h, dpr, zoom, tag, type, editable} (CSS px,
 * MAIN-page viewport-relative) or {found:false, occluded}.
 *
 * The exact strategy leads because everything after it is a GUESS: role+name
 * matches a fuzzy label substring, text matches rendered content, xpath is an
 * index path that rots on re-render, coords rot on re-layout. When the element
 * published a durable identifier (stable-ids.ts) there is nothing to guess at.
 */
export function resolutionScript(ref: DurableRef, op: "click" | "fill", mark?: number | string): string {
	const params = JSON.stringify({
		mark,
		role: ref.role,
		name: ref.name,
		xpath: ref.xpath,
		frameUrl: ref.frameUrl,
		exact: stableSelectors(ref.ids, ref.tag),
		cx: ref.rect.x,
		cy: ref.rect.y,
		cw: ref.rect.width,
		ch: ref.rect.height,
		op,
		row: rowOfName(ref.name),
	});
	return `(() => {
	const p = ${params};
	const occluded = [];
	const lname = (p.name || "").toLowerCase();
	const lnameNorm = lname.replace(/\\s+/g, " ").trim();
	const byName = ${NAME_STRATEGIES_SRC};
${OCCLUSION_HELPERS}
${FRAME_HELPERS}
${EXACT_MATCH_HELPER}
	const roots = rootsForRef(p.frameUrl);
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
	const accExact = ${ACC_EXACT_SRC};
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
	${ROW_HELPERS}
	// A textless control the snapshot named by its row is only that row's
	// control (ref-row.ts): a list that re-rendered since must not hand the
	// click to the neighbour now sitting at the old point.
	const sameRow = (el) => !p.row || (el.textContent || "").trim() !== "" || rowMatches(rowContext(el), p.row);
	if (p.exact && p.exact.length) {
		const hit = exactMatch(roots, p.exact, (el) => vis(el) && sameRow(el), finish, p.cx, p.cy);
		if (hit) return hit;
	}
	{
		const hit = byName({ p, roots, vis, finish, acc, accExact, ROLE_SEL, lname, lnameNorm });
		if (hit) return hit;
	}
	if (p.xpath) {
		for (const root of roots) {
			try {
				const el = root.doc.evaluate(p.xpath, root.doc, null, 9, null).singleNodeValue;
				if (el && vis(el) && sameRow(el)) {
					const hit = finish(el, root, "xpath");
					if (hit) return hit;
				}
			} catch { /* stale xpath */ }
		}
	}
	if (p.op === "click" && p.cw > 0 && p.ch > 0) {
		const atPoint = ${COORDS_STRATEGY_SRC};
		const hit = atPoint({ p, vis, acc, ROLE_SEL, lname, env, describe, occluded });
		if (hit) return hit;
	}
	return { found: false, occluded };
})()`;
}

/** clickByText search across the main document AND same-origin frames:
 *  clickable elements first (exact matches preferred), then any innermost
 *  visible element containing the text. Occluded candidates are skipped,
 *  never blind-clicked. Returned x/y are MAIN-page coords. */
export function textSearchScript(text: string): string {
	return `(() => {
	const q = ${JSON.stringify(text)}.toLowerCase();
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
	const leafText = (el) => (el.textContent || "").trim().toLowerCase();
	const roleOf = (el) => ((el.getAttribute && el.getAttribute("role")) || ({ A: "link", BUTTON: "button" })[el.tagName] || "");
	const picks = [];
	for (const root of roots) {
		for (const el of root.doc.querySelectorAll(CLICKABLE)) {
			if (!vis(el)) continue;
			const t = leafText(el);
			if (!t.includes(q)) continue;
			picks.push([t === q ? 5 : 2, el, root]);
		}
	}
	if (picks.length === 0) {
		for (const root of roots) {
			for (const el of root.doc.querySelectorAll("*")) {
				if (!vis(el)) continue;
				const t = leafText(el);
				if (!t.includes(q)) continue;
				let inner = false;
				for (const c of el.children) if ((c.textContent || "").toLowerCase().includes(q)) { inner = true; break; }
				if (!inner) picks.push([t === q ? 3 : 0, el, root]);
			}
		}
	}
	picks.sort((a, b) => b[0] - a[0]);
	// On a tie at the top score the DOM order carries no signal — prefer a
	// candidate already in its viewport so the click is predictable, and warn
	// the model the match was ambiguous so it can disambiguate with a ref.
	const top = picks.length ? picks[0][0] : -1;
	const tied = picks.filter((pk) => pk[0] === top).length;
	const inVp = (e, dd) => { const r = e.getBoundingClientRect(); const de = dd.documentElement; const vw = (de && de.clientWidth) || 1; const vh = (de && de.clientHeight) || 1; return r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw; };
	if (tied > 1) picks.sort((a, b) => (b[0] - a[0]) || ((inVp(b[1], b[2].doc) ? 1 : 0) - (inVp(a[1], a[2].doc) ? 1 : 0)));
	for (const pick of picks) {
		const el = pick[1];
		const root = pick[2];
		// instant: a smooth-scrolling page would animate past the synchronous
		// re-measure below (same hazard as resolutionScript's finish()).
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
		const res = { found: true, role: roleOf(el), x: x + o.dx, y: y + o.dy,
			dpr: (typeof devicePixelRatio === "number" && devicePixelRatio) || 1,
			zoom: (typeof visualViewport !== "undefined" && visualViewport && visualViewport.scale) || 1 };
		if (tied > 1) res.note = 'matched ' + tied + ' elements for "' + ${JSON.stringify(text)} + '", clicked the first visible — use a ref to target a specific one';
		return res;
	}
	return { found: false };
})()`;
}

