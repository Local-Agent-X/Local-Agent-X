/**
 * The look at a control taken once the mouse is on it, just before the button
 * goes down in the in-app view. The page can answer the mouse coming near: a
 * "Buy it" drawn over the button on hover, a control that moves away. External
 * Chrome looks again the same way (guarded-click.ts pressControlAt).
 *
 * The script that found the point kept its element for this
 * (in-app-script-helpers.ts `hold`), in the isolated world the page cannot see.
 * The point is followed down from the main page, so it also shows a point that
 * was worked out wrong.
 */
import { execChecked } from "./in-app-observe.js";
import { HIT_HELPERS } from "./press-point.js";
import { NotPressed } from "./single-press.js";

const stillThereScript = (x: number, y: number): string => `(() => {
	const kept = document.__laxPress;
	delete document.__laxPress;
	if (!kept || kept.x !== ${JSON.stringify(x)} || kept.y !== ${JSON.stringify(y)}) return {};
${HIT_HELPERS}
	const { el, control } = kept;
	let hit = deepHit(document, kept.x, kept.y), at = kept;
	while (hit && hit.ownerDocument !== el.ownerDocument && (hit.tagName === "IFRAME" || hit.tagName === "FRAME")) {
		let inner = null;
		try { inner = hit.contentDocument; } catch { /* another site's */ }
		at = inner && into(hit, at.x, at.y);
		if (!at) break;
		hit = deepHit(inner, at.x, at.y);
	}
	const its = el.isConnected !== false && (relatedHit(el, hit)
		|| !!(control && control !== el && hit && hit.contains(el) && control.contains(hit)));
	return its ? {} : { by: describe(hit) };
})()`;

/** Throws NotPressed when the point no longer presses the control it was found for. */
export async function stillThere(viewId: string, { x, y }: { x: number; y: number }): Promise<void> {
	const now = await execChecked(viewId, stillThereScript(x, y)) as { by?: unknown } | null;
	if (typeof now?.by === "string") {
		throw new NotPressed("changed", `Nothing was pressed: once the mouse was on the control, ${now.by} was there instead. Look at the page again before you go on.`);
	}
}
