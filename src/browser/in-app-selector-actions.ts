/**
 * Selector-addressed interactions for the embedded WebContentsView.
 *
 * The plain CSS-selector half of the in-app interaction surface: one
 * isolated-world exec each, no resolution chain, no hit-testing. Its sibling
 * in-app-actions.ts owns the ref/text-addressed chain that dispatches REAL
 * input events; these run in the page instead, so they do NOT participate in
 * the desktop's co-drive arbitration.
 *
 * The backend keeps only the ensureView/snapshot orchestration around these.
 */

import { asExecResult, clickScript, fillScript, selectorPointScript, selectScript } from "./in-app-scripts.js";
import { execChecked } from "./in-app-observe.js";
import { clickAtPoint, clickTextInApp, userTookWheel, type InAppActionContext } from "./in-app-actions.js";
import { selectorQuery, selectorTextHint } from "./selector-compat.js";
import { PasswordFieldRefused } from "./password-field-rule.js";
import { markPress, NotPressed, stillToPress, timeToPress, unseenPress } from "./single-press.js";
import { EXEC_TIMEOUT_MS } from "./bridge-client-contract.js";
import { PressStopped, guardViewPress, noteFill } from "./press-guard.js";
import { pressOnQuery } from "./payment-page-script.js";

/**
 * Click what `selector` names. A real mouse press at the element when its
 * centre is its own (selectorPointScript), the way a ref click presses; the
 * page's synthetic `el.click()` only when something else covers that point or
 * it cannot be measured, which is what every selector click used to be.
 * Returns the user-took-the-wheel text when the user is driving the view, or
 * what is known when the click was sent and the page did not answer; throws only
 * when nothing was clicked, so a caller may then try another way.
 */
export async function clickSelectorInApp(ctx: Pick<InAppActionContext, "viewId"> & Partial<InAppActionContext>, selector: string): Promise<string | null> {
	const point = asExecResult(await execChecked(ctx.viewId, selectorPointScript(selector)));
	if (!point.ok) {
		if (point.error === "not-found") throw new Error(`Element not found: ${selector}`);
		throw new Error(`Cannot click ${selector}: ${point.error}`);
	}
	if (point.clear && typeof point.x === "number" && typeof point.y === "number") {
		const pressed = await clickAtPoint(ctx as InAppActionContext, { x: point.x, y: point.y, dpr: point.dpr ?? 1, zoom: point.zoom ?? 1 });
		if (pressed === "unsure") return unseenPress(null, `Clicked: ${selector}`, pressed);
		return pressed === "userActive" ? userTookWheel().text : null;
	}
	// The script clicks as its last step: no answer from it is no answer from the page.
	timeToPress(EXEC_TIMEOUT_MS);
	await guardViewPress(ctx.viewId, pressOnQuery(selectorQuery(selector)));
	stillToPress();
	const raw = await execChecked(ctx.viewId, clickScript(selector)).catch(() => "unanswered");
	markPress(raw === "unanswered" ? "unsure" : asExecResult(raw).ok ? "sure" : "none");
	if (raw === "unanswered") return unseenPress(null, `Clicked: ${selector}`, raw);
	const res = asExecResult(raw);
	if (res.ok) return null;
	if (res.error === "not-found") throw new Error(`Element not found: ${selector}`);
	throw new Error(`Cannot click ${selector}: ${res.error}`);
}

/**
 * Selector click with a click-by-text fallback: when the selector misses but
 * named its target text (text=, :has-text()), run the click-by-text chain
 * (scroll retries + hit-test) before failing the model back for another
 * round-trip. Returns null when the plain selector click landed (caller owns
 * its own snapshot flow), the text-path result text when the fallback fired,
 * and rethrows the original selector error when both miss.
 */
export async function clickSelectorOrTextFallback(
	viewId: string,
	selector: string,
	ctx: InAppActionContext,
): Promise<string | null> {
	try {
		return await clickSelectorInApp(ctx, selector);
	} catch (e) {
		if (e instanceof NotPressed || e instanceof PressStopped) throw e;
		const hint = selectorTextHint(selector);
		if (!hint) throw e;
		const result = await clickTextInApp(ctx, hint);
		if (!result.ok) throw e;
		return `${result.text}\n(selector "${selector}" resolved via visible text "${hint}")`;
	}
}

export async function fillSelectorInApp(viewId: string, selector: string, value: string): Promise<string> {
	await noteFill(viewId);
	const res = asExecResult(await execChecked(viewId, fillScript(selector, value)));
	if (!res.ok) {
		if (res.error === "not-found") throw new Error(`Element not found: ${selector}`);
		if (res.error === "password-field") throw new PasswordFieldRefused();
		throw new Error(`Cannot fill ${selector}: ${res.error}`);
	}
	const actual = typeof res.actual === "string" ? res.actual : "";
	if (actual === value) return `Filled "${selector}" with value (${value.length} chars)`;
	throw new Error(`Fill did not land: expected '${value}' got '${actual}'`);
}

export async function selectOptionInApp(viewId: string, selector: string, value: string): Promise<string> {
	await noteFill(viewId);
	const res = asExecResult(await execChecked(viewId, selectScript(selector, value)));
	if (!res.ok) {
		if (res.error === "not-found") throw new Error(`Element not found: ${selector}`);
		throw new Error(`Cannot select in ${selector}: ${res.error}`);
	}
	const selected = Array.isArray(res.selected) ? res.selected.map(String) : [];
	return `Selected "${selected.join(", ")}" in ${selector}`;
}
