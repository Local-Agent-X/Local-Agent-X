/**
 * Whether a control can be pressed at all, and if not, why: it is off, it cannot
 * be brought onto the screen, or it is a pixel in size for screen readers. A
 * "Delete" that is off beside a "Delete all" is not a reason to press the other:
 * the agent is told, and chooses by name (text-match.ts).
 *
 * Only what is certain counts as unusable. Whatever may be scrolled to, whatever
 * is moved by a transform around it, and whatever this cannot follow is usable
 * and is tried. Whether something lies over the control is not asked here: it may
 * go away.
 *
 * In-page source: declares `whyUnusable(el, sends)`, "" when it can be pressed.
 * `sends`: the click is sent whatever the control says of itself, as the in-app
 * browser does; one marked aria-disabled may work all the same. External Chrome's
 * click waits until that mark is gone.
 */
export const USABLE_HELPERS = `
	const styles = new Map();
	const styled = (el) => { if (!styles.has(el)) styles.set(el, getComputedStyle(el)); return styles.get(el); };
	const set = (value, none) => !!value && !none.includes(value);
	// Moves with what is fixed inside it: the screen is not what holds that.
	const holdsFixed = (s) => set(s.transform, ["none"]) || set(s.perspective, ["none"]) || set(s.filter, ["none"]) || set(s.contain, ["none"]) || set(s.willChange, ["auto"]) || set(s.translate, ["none"]) || set(s.scale, ["none"]) || set(s.rotate, ["none"]);
	// The box an element is laid out in, past the ones an absolute one is not held by.
	const boxAround = (el) => {
		let up = el.parentElement;
		if (styled(el).position === "absolute") while (up && !set(styled(up).position, ["static"]) && !holdsFixed(styled(up))) up = up.parentElement;
		return up || null;
	};
	const apart = (r, h) => ({ x: r.left + r.width <= h.left || r.left >= h.left + h.width, y: r.top + r.height <= h.top || r.top >= h.top + h.height });
	const outOfReach = (el) => {
		const doc = el.ownerDocument || document, root = doc.documentElement, view = doc.defaultView;
		if (!view || !root) return false;
		let r = el.getBoundingClientRect();
		for (let at = el; at && at !== root && at !== doc.body; at = boxAround(at)) {
			if (at !== el && styled(at).display !== "contents") { // that one has no box of its own
				const s = styled(at), h = at.getBoundingClientRect();
				const clipsX = set(s.overflowX, ["visible"]), clipsY = set(s.overflowY, ["visible"]);
				// Folded: it shows nothing of what is in it.
				if ((clipsX && h.width <= 2) || (clipsY && h.height <= 2)) return true;
				const away = apart(r, h);
				if ((clipsX && away.x && at.scrollWidth <= at.clientWidth + 1) || (clipsY && away.y && at.scrollHeight <= at.clientHeight + 1)) return true;
				if ((clipsX && away.x) || (clipsY && away.y)) r = h; // scrolled to, it shows where its box does
			}
			if (styled(at).position === "fixed") {
				for (let up = at.parentElement; up; up = up.parentElement) if (holdsFixed(styled(up))) return false;
				const off = apart(r, { left: 0, top: 0, width: root.clientWidth, height: root.clientHeight });
				return off.x || off.y;
			}
		}
		// Before the beginning of the page there is nothing to scroll to.
		const body = doc.body || root, down = Math.max(view.scrollY || 0, body.scrollTop || 0, root.scrollTop || 0);
		if (r.top + r.height + down <= 0) return true;
		return styled(root).direction !== "rtl" && styled(body).direction !== "rtl" && r.left + r.width + Math.max(view.scrollX || 0, body.scrollLeft || 0, root.scrollLeft || 0) <= 0;
	};
	const pixelInSize = (el) => {
		const small = (n) => { const r = n.getBoundingClientRect(); return r.width <= 2 || r.height <= 2; };
		if (!small(el)) return false;
		const s = styled(el);
		return set(s.overflowX, ["visible"]) || set(s.clip, ["auto"]) || set(s.clipPath, ["none"]) || ![...(el.children || [])].some((c) => !small(c));
	};
	const whyUnusable = (el, sends) => {
		if (el.disabled === true || (el.matches && el.matches(":disabled"))) return "it is off";
		if (!sends && el.getAttribute && el.getAttribute("aria-disabled") === "true") return "it is off";
		if (pixelInSize(el)) return "it is only a pixel in size";
		return outOfReach(el) ? "it is shut away or off the screen" : "";
	};
`;
