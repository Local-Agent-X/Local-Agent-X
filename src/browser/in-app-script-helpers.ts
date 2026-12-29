/**
 * Shared string fragments for the in-app isolated-world scripts
 * (in-app-scripts.ts / in-app-resolve-scripts.ts). Extracted to give the
 * <select> option-matcher, the React-safe value setter, and the
 * occlusion/frame helpers a single home.
 * These are STRING BUILDERS — the JS they emit runs in the view's isolated
 * world, so the free-identifier discipline still applies (document /
 * getComputedStyle / …, plus HTMLInputElement / HTMLTextAreaElement, which
 * every browser realm defines).
 */
import { HIT_HELPERS } from "./press-point.js";
import { FRAME_OF_SRC } from "./ref-frame.js";

/**
 * Write a value the way React sees it. React (>=16) tracks the value on the
 * element instance, so a bare `el.value =` write is deduped by its value
 * tracker and onChange never fires — the field reads back as filled while the
 * framework's state stays empty. Writing through the prototype's native setter
 * defeats the tracker (parity with secret-ops.ts fillSecretScript). `elVar` is
 * an in-scope element variable; `valExpr` a JS expression for the new value.
 */
export function nativeValueSetStmt(elVar: string, valExpr: string): string {
	return `const __proto = ${elVar} instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
			: ${elVar} instanceof HTMLInputElement ? HTMLInputElement.prototype : null;
		const __desc = __proto && Object.getOwnPropertyDescriptor(__proto, "value");
		if (__desc && __desc.set) __desc.set.call(${elVar}, ${valExpr}); else ${elVar}.value = ${valExpr};`;
}

/**
 * Resolve a <select> option against a target string: exact value/label/text
 * first (CDP/HTML parity), then a trimmed + case-insensitive fallback so a
 * model emitting "In Stock" still matches an "in stock" option. `optionsExpr`
 * is a JS expression for the option array; `valExpr` for the target string.
 */
export function selectOptionMatchExpr(optionsExpr: string, valExpr: string): string {
	return `((__o, __t) => __o.find((o) => o.value === __t || o.label === __t || o.text === __t)
			|| __o.find((o) => { const __v = __t.trim().toLowerCase();
				return (o.value || "").trim().toLowerCase() === __v || (o.label || "").trim().toLowerCase() === __v || (o.text || "").trim().toLowerCase() === __v; }))(${optionsExpr}, ${valExpr})`;
}

/**
 * EXACT ref resolution by stable identifier — the strategy that runs BEFORE
 * the fuzzy role+name / text / xpath / coords chain (in-app-resolve-scripts.ts
 * resolutionScript). `sels` is stableSelectors(ref.ids, ref.tag) from
 * stable-ids.ts; each entry's `sel` already constrains the match to the ref's
 * tag, so an INPUT ref can never land on the LABEL sharing its data-testid.
 *
 * Exported as a bare arrow source (like ACC_MATCH_SRC) so the candidate-choice
 * rules are executable in a unit test rather than asserted by reading the
 * emitted string. Params are passed in — no free identifiers — so the fragment
 * is independent of the enclosing script's scope: `vis` is the visibility
 * predicate, `finish` the scroll + hit-test + frame-offset step (returns the
 * resolved hit, or null after recording an occlusion), and cx/cy the ref's
 * observed centre.
 */
export const EXACT_MATCH_SRC = `(roots, sels, vis, finish, cx, cy) => {
	const dist = (el) => {
		const r = el.getBoundingClientRect && el.getBoundingClientRect();
		if (!r) return Number.MAX_VALUE;
		const dx = r.left + r.width / 2 - cx, dy = r.top + r.height / 2 - cy;
		return dx * dx + dy * dy;
	};
	for (const s of sels) {
		for (const root of roots) {
			let list = [];
			try { list = root.doc.querySelectorAll(s.sel); } catch { continue; }
			const cands = [];
			for (const el of list) if (vis(el)) cands.push(el);
			if (cands.length === 0) continue;
			// A key CAN be shared (a radio group's name, a repeated placeholder).
			// Pick the candidate nearest the observed centre: the coords came from
			// the same snapshot as the ref, so proximity is the only ordering that
			// reflects the element the model actually saw. DOM order does not.
			let best = cands[0];
			if (cands.length > 1) for (const el of cands) if (dist(el) < dist(best)) best = el;
			const hit = finish(best, root, "exact");
			if (hit) { hit.key = s.key; return hit; }
		}
	}
	return null;
}`;

/**
 * Where a click presses a candidate, shared by resolutionScript and
 * textSearchScript (in-app-resolve-scripts.ts). A click goes to whatever is
 * drawn at its point, so it is sent only where press-point.ts says it presses
 * the control: the one rule for both browsers. When something small lies over
 * the centre (an icon, a badge), another point of the control is tried; when
 * no point is clear, nothing is clicked and what lies there is named, since it
 * may be another control ("Claim offer" over "Pay now"). Small means no more
 * than twice the control's area and mostly within its bounds; a modal,
 * backdrop, toast or full-viewport layer never is. overlayLike sizes against
 * the element's OWN document (frame-local viewport for iframe candidates).
 */
export const OCCLUSION_HELPERS = `
	const { CONTROLS, deepHit, relatedHit, describe, boxOf, outOf } = (() => { ${HIT_HELPERS} return { CONTROLS, deepHit, relatedHit, describe, boxOf, outOf }; })();
	const overlayLike = (n, dd, el) => {
		const de = (dd || document).documentElement;
		const vw = (de && de.clientWidth) || 1;
		const vh = (de && de.clientHeight) || 1;
		let m = n, hops = 0;
		while (m && m.getBoundingClientRect && hops < 5) {
			if (m.contains && m.contains(el)) return false; // both lie in it: a badge in the same dialog
			const role = (m.getAttribute && (m.getAttribute("role") || "")) || "";
			if (m.tagName === "DIALOG" || role === "dialog" || role === "alertdialog" || role === "status" || role === "alert"
				|| (m.getAttribute && (m.getAttribute("aria-modal") === "true" || m.getAttribute("aria-live")))) return true;
			const label = ((typeof m.className === "string" ? m.className : "") + " " + (m.id || ""));
			if (/(overlay|backdrop|modal|dialog|drawer|toast|snackbar|interstitial|cookie|consent|paywall)/i.test(label)) return true;
			const rr = m.getBoundingClientRect();
			const ss = getComputedStyle(m);
			if ((ss.position === "fixed" || ss.position === "sticky") && rr.width >= vw * 0.9 && rr.height >= vh * 0.5) return true;
			m = m.parentElement; hops++;
		}
		return false;
	};
	const benignOverlap = (hit, r, dd, el) => {
		if (!hit || !hit.getBoundingClientRect || overlayLike(hit, dd, el)) return false;
		const rh = hit.getBoundingClientRect();
		const hitArea = Math.max(1, rh.width * rh.height);
		if (hitArea > Math.max(1, r.width * r.height) * 2) return false;
		const ix = Math.max(0, Math.min(r.left + r.width, rh.left + rh.width) - Math.max(r.left, rh.left));
		const iy = Math.max(0, Math.min(r.top + r.height, rh.top + rh.height) - Math.max(r.top, rh.top));
		return (ix * iy) / hitArea >= 0.5;
	};
	// A click there presses el, or the control that el's words belong to.
	const presses = (el, hit, control) => relatedHit(el, hit)
		|| !!(control && control !== el && hit && hit.contains && hit.contains(el) && control.contains(hit));
	// Kept for the look that is taken once the mouse is there (in-app-press-check.ts).
	const hold = (el, control, x, y) => { document.__laxPress = { el, control, x, y }; };
	// Where a click presses el: {x, y, w, h} in the main page, or {why} it cannot.
	// \`probe\`: try el's other points when only something small lies on its centre.
	// \`control\`: the control whose words el holds, when el is only those words.
	// Read after any scroll: a frame's place moves with it.
	const pointOn = (el, root, probe, control) => {
		const r = boxOf(el);
		const inMain = (x, y) => (root.frameEl ? outOf(root.frameEl, x, y) : { x, y });
		const from = inMain(r.left, r.top), to = inMain(r.left + r.width, r.top + r.height);
		if (!from || !to) return { why: "a frame drawn at an angle" };
		const inPage = { left: from.x, top: from.y, width: to.x - from.x, height: to.y - from.y };
		const look = (fx, fy) => {
			const lx = r.left + r.width * fx, ly = r.top + r.height * fy;
			const { x, y } = inMain(lx, ly);
			// A frame that scrolling could not bring into the main viewport: dead air.
			if (mainViewportMiss(root, x, y)) return { why: "offscreen-frame(" + (x | 0) + "," + (y | 0) + ")" };
			// The frame's own hit-test cannot see a layer of the main document over it.
			const cover = frameCover(root, x, y);
			if (!cover.ok) return { why: "covered-frame:" + describe(cover.hit), small: benignOverlap(cover.hit, inPage, document, root.frameEl) };
			const hit = deepHit(root.doc, lx, ly);
			if (!presses(el, hit, control)) return { why: describe(hit), small: benignOverlap(hit, r, root.doc, el) };
			const point = { x, y, w: r.width, h: r.height };
			// A control inside el (the "Delete" of a card) takes the press as well: beside it, when there is a beside.
			const own = hit && hit.closest && hit.closest(CONTROLS);
			return own && own !== el && el.contains && el.contains(own) ? { ...point, inner: true } : point;
		};
		const centre = look(0.5, 0.5);
		if (!probe || !(centre.small || centre.inner)) return centre;
		for (const fy of [0.5, 0.25, 0.75, 0.1, 0.9]) {
			for (const fx of [0.5, 0.25, 0.75, 0.1, 0.9]) {
				const point = look(fx, fy);
				if (!point.why && !point.inner) return point;
			}
		}
		return centre;
	};
`;

/** Same-origin frame roots + main-page offset for the resolution scripts.
 *  A root is { doc, frameEl } (frameEl null = main document); the offset is
 *  read at USE time, never cached — scrollIntoView moves the frame's rect.
 *  mainViewportMiss guards frame-derived coords: a frame candidate whose
 *  final MAIN-page point falls outside the main viewport (offscreen/clipped/
 *  hidden iframes) must be rejected, not clicked into dead air.
 *  frameCover closes the other half of that contract: the frame-local
 *  hit-test cannot see a MAIN-document layer stacked over the iframe (modal,
 *  backdrop, toast), so the final main-page point is re-hit-tested in the
 *  main document and must land on the frame element itself. Requires
 *  OCCLUSION_HELPERS in scope when actually invoked. */
export const FRAME_HELPERS = `
	const sameOriginRoots = () => {
		const out = [];
		for (const f of document.querySelectorAll("iframe, frame")) {
			try {
				if (f.contentDocument) out.push({ doc: f.contentDocument, frameEl: f, src: (f.getAttribute("src") || "") });
			} catch { /* cross-origin */ }
		}
		return out;
	};
	const frameOffset = (root) => {
		if (!root.frameEl) return { dx: 0, dy: 0 };
		const fr = root.frameEl.getBoundingClientRect();
		return { dx: fr.left, dy: fr.top };
	};
	// The document a ref is in, or none when its frame is gone (ref-frame.ts).
	const rootsForRef = (p) => {
		if (p.frameUrl === undefined || p.frameUrl === null) return [{ doc: document, frameEl: null }];
		const frames = [...document.querySelectorAll("iframe, frame")];
		const src = (f) => f.getAttribute("src") || "";
		const f = frames[(${FRAME_OF_SRC})(frames.map(src), p.frameUrl, p.frame)];
		try { return f && f.contentDocument ? [{ doc: f.contentDocument, frameEl: f, src: src(f) }] : []; } catch { return []; /* another site's */ }
	};
	const mainViewportMiss = (root, x, y) => {
		if (!root.frameEl) return false; // main-doc candidates keep pre-frame behavior
		const de = document.documentElement;
		return x < 0 || y < 0 || x >= ((de && de.clientWidth) || 1) || y >= ((de && de.clientHeight) || 1);
	};
	const frameCover = (root, mx, my) => {
		if (!root.frameEl) return { ok: true }; // main-doc candidates keep their own hit-test
		const hit = deepHit(document, mx, my);
		if (!hit || hit === root.frameEl) return { ok: true }; // null: nothing stacked at the point (or bare fake DOM)
		return { ok: false, hit };
	};
`;
