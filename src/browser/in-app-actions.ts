/**
 * In-app backend interactions (chunk A2) — the ref/text resolution chain and
 * REAL input events for the embedded WebContentsView.
 *
 * Ports the CDP semantics from actions.ts / interactions.ts:
 *   resolution order exact stable identifier (stable-ids.ts) → role+name →
 *   visible text (click only) → XPath → stored coords (click only), retry
 *   after 1.5s on a total miss, then once more after a re-observe. Return
 *   strings match interactions.ts shapes exactly — the model consumes them.
 *
 * Two deliberate improvements over the CDP path:
 *   - Each resolution attempt is ONE isolated-world exec round-trip: the
 *     script finds the element, scrolls it into view, re-reads its rect, and
 *     hit-tests elementFromPoint at the center. If the hit-test misses
 *     (occluded by an overlay) we fall DOWN the chain instead of blind-
 *     clicking, and log it.
 *   - Clicks/typing are dispatched as REAL input events (browserInput →
 *     webContents.sendInputEvent), so isTrusted-gated pages work. When the
 *     desktop refuses input because the HUMAN is driving the view (co-drive
 *     lock), the action returns USER_TOOK_WHEEL with userActive=true so the
 *     tool layer resets the progress guard instead of tripping it.
 */

import type { Page } from "playwright";
import { ObservationRegistry, type DurableRef } from "./observation.js";
import { waitForStability } from "./stability.js";
import {
	browserInput,
	BridgeUnavailableError,
	browserLifecycle,
	isUserActiveResult,
	type BridgeInputEvent,
	type BridgeInputModifier,
} from "./bridge-client.js";
import { LINE_BREAK, bridgeKeyEvents } from "./key-press.js";
import { execChecked } from "./in-app-observe.js";
import { asExecResult } from "./in-app-scripts.js";
import { resolutionScript, textSearchScript } from "./in-app-resolve-scripts.js";
import { selectFillScript, stableFillScript } from "./in-app-fill-scripts.js";
import { hasStableIds } from "./stable-ids.js";
import { nowCalled, whyNone } from "./ref-fit.js";
import { mayTick, TICK_MS } from "./name-marks.js";
import { exactUnusable, mustBeSure, takenFor, unsureOf } from "./text-match.js";
import { byWordsOrNumber } from "./actions.js";
import type { ControlFacts } from "./control-facts.js";
import { approvedAsNamedOnly, checkTaken, markPress, reportPress, stillToPress, timeToPress, unseenPress } from "./single-press.js";
import { PASSWORD_FIELD_REFUSAL, isPasswordFieldType } from "./password-field-rule.js";
import { guardViewPress, noteFill } from "./press-guard.js";
import { pressAtPoint } from "./payment-page-script.js";
import type { InteractionResult } from "./backend.js";
import { createLogger } from "../logger.js";

const logger = createLogger("browser.in-app.actions");

// ── Constants ─────────

/** Interaction outcome when the desktop's co-drive lock refused agent input:
 *  the human is actively driving the view. Surfaced verbatim to the model;
 *  carried with userActive=true so applyProgressGuard resets instead of
 *  counting the preempted action as a stall. */
export const USER_TOOK_WHEEL =
	"User took the wheel — the human is actively driving the in-app browser view, so this action was " +
	"not delivered. Wait for them to finish (or ask them to hand control back), then retry.";

/** KB1 / plan invariant S1-5: never capture pixels while a credential field
 *  has focus in the co-driven view (the user may be mid-password). The guard
 *  fails CLOSED: focus inside an unreadable cross-origin embed (bank/Stripe/
 *  Plaid/OAuth login) is treated as credential-bearing, so the message names
 *  BOTH reasons — the user needs to know why an innocuous-looking embed blocked
 *  the capture. */
export const CREDENTIAL_CAPTURE_BLOCKED =
	"Screenshot blocked: a credential field is focused in the co-driven browser, " +
	"or focus is inside an embedded frame (treated as credential-bearing since its " +
	"contents can't be inspected). Ask the user to click elsewhere first.";

/** A file picker is native chrome: no typed value and no DOM write reaches it,
 *  so a fill is refused and pointed at the one action that does (in-app-
 *  upload.ts hands the file over the DevTools protocol, as setInputFiles does). */
export const FILE_INPUT_NEEDS_HUMAN =
	"is a file input — a fill cannot reach it. Use action 'upload' with this ref and 'path' " +
	"(a local file you may read) to hand it the file.";

const RESOLVE_RETRY_DELAY_MS = 1_500; // CDP parity: actions.ts waits 1.5s before its second chain pass
const CLICK_TEXT_BUDGET_MS = 12_000; // CDP parity: actions.ts CLICK_TEXT_BUDGET
const CLICK_TEXT_ATTEMPTS = 3;
const TEXT_SCROLL_SETTLE_MS = 400;

// ── Coordinate conversion ─────────

/**
 * CSS px (viewport-relative, from getBoundingClientRect) → the view's own
 * DIP coordinate space (what webContents.sendInputEvent consumes).
 *
 * The view's DIP space matches its content viewport 1:1 at zoom 1. Page zoom
 * (visualViewport.scale ≠ 1) shrinks/grows CSS px relative to DIPs, so we
 * multiply. Device pixel ratio does NOT enter the conversion — DIPs are
 * DPR-independent by definition (a Retina display changes physical pixels,
 * not the DIP grid); `dpr` is accepted so callers pass the full measurement
 * and the invariance is unit-tested, not assumed.
 */
export function cssToViewDip(xCss: number, yCss: number, zoom: number, _dpr: number): { x: number; y: number } {
	return { x: Math.round(xCss * zoom), y: Math.round(yCss * zoom) };
}

/** Cross-platform select-all chord modifier for the fill clear sequence. */
export function selectAllModifier(platform: NodeJS.Platform): BridgeInputModifier {
	return platform === "darwin" ? "meta" : "control";
}

// ── Context ─────────

export interface InAppActionContext {
	viewId: string;
	/** BridgeObservePage via asObservePage — the shared observation adapter. */
	page: Page;
	registry: ObservationRegistry;
	/** Test seam; defaults to process.platform. */
	platform?: NodeJS.Platform;
	/** Test seam; defaults to RESOLVE_RETRY_DELAY_MS. */
	retryDelayMs?: number;
	/** Test seam; defaults to TEXT_SCROLL_SETTLE_MS. */
	settleMs?: number;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
}

// ── In-page scripts (isolated world) ─────────

/** Result of one resolution round-trip. Coordinates are CSS px relative to
 *  the viewport, measured AFTER scrollIntoView + hit-test. */
export interface ResolvedTarget {
	found: true;
	via: "exact" | "role" | "text" | "xpath" | "coords";
	/** Set on an "exact" hit: the stable key that matched, e.g. `id="po-number"`. */
	key?: string;
	/** What the control is called now, when that is not what the ref is called. */
	now?: string;
	/** The control as it is now, when it is called something else. */
	is?: ControlFacts;
	x: number;
	y: number;
	w: number;
	h: number;
	dpr: number;
	zoom: number;
	tag: string;
	type: string;
	editable: boolean;
	/** Set when the hit-test landed on an unrelated-but-benign overlapping
	 *  element (icon, ripple span, styled sibling): the click is dispatched at
	 *  the point anyway — same element a human click would land on. Carries
	 *  the overlapper's tag#id/.class for the result message. */
	through?: string;
}
interface ResolveMiss {
	found: false;
	/** Strategies that MATCHED an element but failed the elementFromPoint
	 *  hit-test (occluded) — logged, never blind-clicked. */
	occluded?: string[];
	/** Why there is no control to act on, when that is known (ref-fit.ts). */
	why?: string;
	/** The name of what stands in its place, and is not it. */
	called?: string;
	/** Several fit and nothing tells them apart. */
	unclear?: boolean;
}
type ResolveOutcome = ResolvedTarget | ResolveMiss;

export function asResolveOutcome(raw: unknown): ResolveOutcome {
	if (raw && typeof raw === "object" && (raw as { found?: unknown }).found === true) {
		return raw as ResolvedTarget;
	}
	const miss = raw as { occluded?: unknown; unclear?: number; frameGone?: boolean; called?: string } | null;
	return { found: false, occluded: Array.isArray(miss?.occluded) ? miss.occluded.map(String) : [], why: whyNone(miss ?? {}), called: miss?.called, unclear: !!miss?.unclear };
}

const SCROLL_ONE_VIEWPORT_SCRIPT =
	"document.scrollingElement && document.scrollingElement.scrollBy(0, document.documentElement.clientHeight)";

// ── Drivers ─────────

/** Pre-exec arbitration (C1): exec-driven MUTATIONS (select .value) don't go
 *  through the desktop input gate, so probe the co-drive lock via the
 *  lifecycle ping first. A failed ping reads as "not active" — the input
 *  path is still enforced desktop-side. */
export async function isViewUserActive(viewId: string): Promise<boolean> {
	try {
		const { ping } = await browserLifecycle("ping", viewId);
		return ping?.userActive === true;
	} catch {
		return false;
	}
}

/** InteractionResult carries only { ok, text } (backend.ts), so the co-drive
 *  refusal is signalled by the EXACT USER_TOOK_WHEEL text — the tool layer
 *  (act.ts) matches it to stamp ToolResult metadata.userActive and reset the
 *  progress breaker. Keep this the single carrier of the signal. */
export function userTookWheel(): InteractionResult {
	return { ok: false, text: USER_TOOK_WHEEL };
}

/** Misses carry the LAST pass's occluder diagnostics ("strategy:occluder"),
 *  threaded into the model-facing failure so "occluded" names the actual
 *  obstruction instead of reading as a site bug. `mark` stamps the element
 *  the chain settles on (resolutionScript's data-lax-ref) for a caller that
 *  then acts on it by selector. */
export async function resolveWithRetry(
	ctx: InAppActionContext,
	ref: DurableRef,
	op: "click" | "fill",
	mark?: number | string,
): Promise<ResolveOutcome> {
	const delay = ctx.retryDelayMs ?? RESOLVE_RETRY_DELAY_MS;
	let lastOccluded: string[] = [];
	let why: string | undefined;
	let current = ref;
	for (let attempt = 0; attempt < 3; attempt++) {
		const look = async (ticked?: { name: string; at: number }) => asResolveOutcome(await execChecked(ctx.viewId, resolutionScript(current, op, mark, ticked)));
		let out = await look();
		if (!out.found && out.called && mayTick(current.name, out.called)) {
			const ticked = { name: out.called, at: Date.now() };
			await sleep(TICK_MS);
			out = await look(ticked);
		}
		if (out.found) {
			if (op === "click" && out.is) checkTaken(out.is);
			return out;
		}
		lastOccluded = out.occluded ?? [];
		why = out.why;
		if (lastOccluded.length > 0) {
			logger.info(
				`[in-app] ref ${ref.id}: hit-test missed for ${lastOccluded.join(",")} (occluded) — refusing blind ${op}`,
			);
		}
		// Pass 1 → wait 1.5s (CDP actions.ts parity); pass 2 → re-observe
		// (interactions.ts clickRefOn/fillRefOn parity); pass 3 → give up.
		if (attempt === 0) await sleep(delay);
		else if (attempt === 1) {
			// A new look may give the number to another control of the name: not
			// when several fit already, nor after a yes for this one.
			if (out.unclear || approvedAsNamedOnly()) break;
			await ctx.registry.observe(ctx.page).catch(() => {});
			// Its address and place as they are now.
			current = ctx.registry.recoverStaleRef(ref.id) ?? ref;
		}
	}
	return { found: false, occluded: lastOccluded, why };
}

export function viaMessage(ref: DurableRef, op: "click" | "fill" | "upload", hit: ResolvedTarget): string {
	// A benign overlapper took the hit-test — say so, so an unexpected outcome
	// reads as "clicked the thing on top" instead of a silent mystery.
	const through = (hit.through ? ` (through overlapping ${hit.through})` : "") + nowCalled(hit.now);
	switch (hit.via) {
		case "exact":
			return `[${ref.id}] ${op} via ${hit.key || "stable id"}${through}`;
		case "role":
			return `[${ref.id}] ${op} via role/name (${ref.role} "${ref.name}")${through}`;
		case "text":
			return `[${ref.id}] ${op} via visible text "${ref.name}"${through}`;
		case "xpath":
			return `[${ref.id}] ${op} via XPath${through}`;
		case "coords":
			return `[${ref.id}] ${op} via coords (${hit.x},${hit.y}) — layout-dependent, verify result`;
	}
}

/**
 * Resolve a ref id, transparently recovering a STALE one: on a registry miss,
 * take a fresh observation (refreshing the map) and remap via
 * recoverStaleRef (signature, then unique role+name). The model keeps its old
 * id working across a page re-render instead of burning a turn on
 * "take a fresh observation". An unrecoverable id fails WITH the fresh
 * snapshot so the retry has real refs to aim at.
 */
export async function resolveRefOrFail(
	ctx: InAppActionContext,
	refId: number,
): Promise<{ ref: DurableRef; note: string } | { fail: InteractionResult }> {
	const direct = ctx.registry.get(refId);
	if (direct) {
		checkTaken(direct);
		return { ref: direct, note: "" };
	}
	let snapshot = "";
	try {
		snapshot = ObservationRegistry.format(await ctx.registry.observe(ctx.page));
	} catch { /* recovery below still gets whatever the registry holds */ }
	const ref = ctx.registry.recoverStaleRef(refId);
	if (ref) {
		checkTaken(ref);
		logger.info(`[in-app] stale ref [${refId}] recovered as [${ref.id}] (${ref.role} "${ref.name}")`);
		return { ref, note: ` (stale ref [${refId}] auto-recovered as [${ref.id}])` };
	}
	return {
		fail: {
			ok: false,
			text: `Ref [${refId}] not found — take a fresh observation${snapshot ? `\n\nCurrent page:\n\n${snapshot}` : ""}`,
		},
	};
}

export async function failedWithSnapshot(ctx: InAppActionContext, ref: DurableRef, { occluded = [], why: none = "" }: { occluded?: string[]; why?: string } = {}): Promise<InteractionResult> {
	const refreshed = ObservationRegistry.format(await ctx.registry.observe(ctx.page));
	// Name what intercepted each strategy's hit-test. Without this the model
	// reads "all strategies failed" as a broken site; with it, a real overlay
	// (modal backdrop, toast region) is identified by tag/id/class.
	const why = occluded.length > 0
		? ` Hit-tests were intercepted (strategy:occluder): ${occluded.join(", ")} — an overlay may need dismissing first.`
		: "";
	return {
		ok: false,
		text: `[${ref.id}] ${ref.role} "${ref.name}" — all resolution strategies failed.${none}${why} Re-observe the page.\n\nCurrent page:\n\n${refreshed}`,
	};
}

/** mouseMove → mouseDown → mouseUp (left, clickCount 1) at the target. What is
 *  there is judged once the mouse is on it, since a page can answer the mouse
 *  coming near (press-guard.ts). `toType`: the click only puts the cursor in a
 *  field. */
export async function clickAtPoint(ctx: InAppActionContext, hit: { x: number; y: number; zoom: number; dpr: number }, toType = false): Promise<"done" | "userActive" | "unsure"> {
	timeToPress(CLICK_TEXT_BUDGET_MS);
	const { x, y } = cssToViewDip(hit.x, hit.y, hit.zoom, hit.dpr);
	if (isUserActiveResult(await browserInput(ctx.viewId, { type: "mouseMove", x, y }))) return "userActive";
	await guardViewPress(ctx.viewId, pressAtPoint(hit.x, hit.y), toType);
	const events: BridgeInputEvent[] = [
		{ type: "mouseDown", x, y, button: "left", clickCount: 1 },
		{ type: "mouseUp", x, y, button: "left", clickCount: 1 },
	];
	stillToPress();
	let pressing = false;
	try {
		for (const event of events) {
			if (event.type === "mouseDown") { pressing = true; markPress("unsure"); }
			// Refused before the button went down, nothing was pressed.
			if (isUserActiveResult(await browserInput(ctx.viewId, event))) {
				if (event.type === "mouseUp") return "unsure";
				markPress("none");
				return "userActive";
			}
		}
	} catch (e) {
		if (!pressing || e instanceof BridgeUnavailableError) throw e;
		return "unsure";
	}
	markPress("sure");
	return "done";
}

/** What a click that was sent comes back as: the page after it, or what is known
 *  when the page does not let itself be read (single-press.ts). */
async function clicked(ctx: InAppActionContext, press: "done" | "unsure", message: string): Promise<InteractionResult> {
	return { ok: true, text: await reportPress(ctx.page, press === "done" ? "landed" : press, message, async () => {
		await waitForStability(ctx.page, { maxWait: 2500 });
		const after = ObservationRegistry.format(await ctx.registry.observe(ctx.page));
		return `${message}\nPage: ${ctx.page.url()}\n\n${after}`;
	}) };
}

/** Select-all + Delete, then REAL per-character typing (char events). Works
 *  for <input>/<textarea> and contenteditable alike — key events, no .value.
 *  A newline is no character: typed as one it vanishes. In a field that holds
 *  lines it is Shift+Enter, which starts a line where a bare Enter may send
 *  the message; anywhere else it is a space, since there Enter submits. */
async function typeReplace(ctx: InAppActionContext, value: string, holdsLines: boolean): Promise<"done" | "userActive"> {
	const mod = selectAllModifier(ctx.platform ?? process.platform);
	const events: BridgeInputEvent[] = [
		{ type: "keyDown", keyCode: "a", modifiers: [mod] },
		{ type: "keyUp", keyCode: "a", modifiers: [mod] },
		{ type: "keyDown", keyCode: "Delete" },
		{ type: "keyUp", keyCode: "Delete" },
	];
	const lineBreak = bridgeKeyEvents(LINE_BREAK);
	for (const ch of value.replace(/\r\n?/g, "\n")) {
		if (ch !== "\n") events.push({ type: "char", keyCode: ch });
		else if (holdsLines) events.push(...lineBreak.down, ...lineBreak.up);
		else events.push({ type: "char", keyCode: " " });
	}
	for (const event of events) {
		if (isUserActiveResult(await browserInput(ctx.viewId, event))) return "userActive";
	}
	return "done";
}

export async function clickRefInApp(ctx: InAppActionContext, refId: number): Promise<InteractionResult> {
	const resolved = await resolveRefOrFail(ctx, refId);
	if ("fail" in resolved) return resolved.fail;
	const { ref, note } = resolved;
	const hit = await resolveWithRetry(ctx, ref, "click");
	if (!hit.found) return failedWithSnapshot(ctx, ref, hit);
	const press = await clickAtPoint(ctx, hit);
	return press === "userActive" ? userTookWheel() : clicked(ctx, press, `${viaMessage(ref, "click", hit)}${note}`);
}

export async function fillRefInApp(ctx: InAppActionContext, refId: number, value: string): Promise<InteractionResult> {
	const resolved = await resolveRefOrFail(ctx, refId);
	if ("fail" in resolved) return resolved.fail;
	const { ref, note } = resolved;
	if (isPasswordFieldType(ref.type)) return { ok: false, text: `[${ref.id}] ${PASSWORD_FIELD_REFUSAL}` };
	const hit = await resolveWithRetry(ctx, ref, "fill");
	if (!hit.found) {
		// The coordinate path missed — but a hit-test refusal is about PIXELS
		// (covered, clipped, un-scrollable frame), and a ref with a stable
		// identifier has no doubt about WHICH element to write to. Write to the
		// node directly rather than failing a fill that is perfectly well-defined.
		const refreshedRef = ctx.registry.get(ref.id) ?? ctx.registry.recoverStaleRef(ref.id) ?? ref;
		if (hasStableIds(refreshedRef.ids)) {
			await noteFill(ctx.viewId);
			const res = asExecResult(await execChecked(ctx.viewId, stableFillScript(refreshedRef, value)));
			if (res.ok) {
				const key = (res as { key?: string }).key || "stable id";
				return { ok: true, text: `[${ref.id}] fill via ${key}${note} — ${value.length} chars (element was not clickable; wrote to the field directly)` };
			}
			if (res.error === "file-input") return { ok: false, text: `[${ref.id}] ${FILE_INPUT_NEEDS_HUMAN}` };
			if (res.error === "password-field") return { ok: false, text: `[${ref.id}] ${PASSWORD_FIELD_REFUSAL}` };
		}
		return failedWithSnapshot(ctx, ref, hit);
	}

	if (hit.tag === "INPUT" && hit.type === "file") {
		return { ok: false, text: `[${ref.id}] ${FILE_INPUT_NEEDS_HUMAN}` };
	}
	// The element at the point may not be the one the snapshot named.
	if (hit.tag === "INPUT" && isPasswordFieldType(hit.type)) return { ok: false, text: `[${ref.id}] ${PASSWORD_FIELD_REFUSAL}` };
	if (hit.tag === "SELECT") {
		// Per A1 the agent is no longer auto-yielded while the user is driving —
		// the SELECT mutation proceeds regardless; the user interrupts via Stop.
		await noteFill(ctx.viewId);
		const res = asExecResult(await execChecked(ctx.viewId, selectFillScript(ref, value)));
		if (!res.ok) {
			return { ok: false, text: `[${ref.id}] fill failed: ${res.error} — re-observe, or use select with a CSS selector` };
		}
		return { ok: true, text: `${viaMessage(ref, "fill", hit)}${note} — ${value.length} chars` };
	}
	const press = await clickAtPoint(ctx, hit, true);
	if (press === "userActive") return userTookWheel();
	if (press === "unsure") return { ok: false, text: unseenPress(ctx.page, `[${ref.id}] fill: the field was clicked and nothing was typed`, press) };
	if ((await typeReplace(ctx, value, hit.tag === "TEXTAREA" || hit.editable)) === "userActive") return userTookWheel();
	return { ok: true, text: `${viaMessage(ref, "fill", hit)}${note} — ${value.length} chars` };
}

/** What the page's search for a control by words came to (textSearchScript). */
interface TextSearch { found?: boolean; taken?: ControlFacts; unusable?: string; longer?: unknown; names?: string[]; role?: string; x: number; y: number; dpr: number; zoom: number; name?: string; note?: string }

/** The control `clickTextInApp` would press for these words as the page is, read
 *  and not pressed, with the page left where it was; null when there is none that
 *  can be pressed (a dialog lies over it), or only text that is
 *  in no control. One that comes later is judged when it is pressed. */
export async function controlByTextInApp(ctx: InAppActionContext, text: string, refs: readonly DurableRef[] = []): Promise<ControlFacts | null> {
	const search = async () => {
		const found = (await execChecked(ctx.viewId, textSearchScript(text, true))) as TextSearch | null;
		mustBeSure(text, found?.names, refs);
		return found?.taken ?? null;
	};
	return byWordsOrNumber(refs, text, search, (found) => found === null, async (ref) => ref);
}

/** A click by words, as the page or the list has them. */
export const clickWordsInApp = (ctx: InAppActionContext, text: string, refs: readonly DurableRef[] = []): Promise<InteractionResult> =>
	byWordsOrNumber<InteractionResult & { missing?: boolean }>(refs, text, () => clickTextInApp(ctx, text, CLICK_TEXT_BUDGET_MS, refs), (found) => found.missing === true, (ref) => clickRefInApp(ctx, ref.id));

/** `missing`: no control is called what the words say. */
export async function clickTextInApp(ctx: InAppActionContext, text: string, budgetMs = CLICK_TEXT_BUDGET_MS, refs: readonly DurableRef[] = []): Promise<InteractionResult & { missing?: boolean }> {
	await waitForStability(ctx.page);
	const deadline = Date.now() + budgetMs;
	for (let attempt = 0; attempt < CLICK_TEXT_ATTEMPTS; attempt++) {
		const raw = await execChecked(ctx.viewId, textSearchScript(text));
		const search = raw && typeof raw === "object" ? raw as TextSearch : null;
		if (search?.found === true) {
			const unsure = unsureOf(text, search.names ?? [], refs);
			if (unsure) return { ok: false, missing: true, text: unsure };
			checkTaken(search.taken);
			const press = await clickAtPoint(ctx, { x: search.x, y: search.y, zoom: search.zoom, dpr: search.dpr });
			if (press === "userActive") return userTookWheel();
			const message = search.role ? `clicked ${search.role} "${text}"` : `clicked visible text "${text}"`;
			// Surface the in-page disambiguation hint (set when several elements
			// tied on score) so the model knows to target a specific ref next time.
			const note = typeof search.note === "string" && search.note ? ` — ${search.note}` : "";
			return clicked(ctx, press, `${message}${takenFor(text, search.name)}${note}`);
		}
		if (search?.unusable) return { ok: false, text: exactUnusable(text, search.unusable, search.longer, refs) };
		if (Date.now() >= deadline) break;
		if (attempt < CLICK_TEXT_ATTEMPTS - 1) {
			await execChecked(ctx.viewId, SCROLL_ONE_VIEWPORT_SCRIPT).catch(() => { /* keep searching */ });
			await sleep(ctx.settleMs ?? TEXT_SCROLL_SETTLE_MS);
		}
	}
	return {
		ok: false, missing: true,
		text: `no clickable element matching text "${text}" found (it may be covered by an overlay — try web_fetch or a different source)`,
	};
}
