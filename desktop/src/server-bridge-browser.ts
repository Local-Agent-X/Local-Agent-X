/**
 * Browser-view message family for the server↔desktop bridge.
 *
 * Dispatched from server-bridge.ts (same transport, same reply idiom:
 * "<type>-result" carrying the request id). Drives the WebContentsView
 * pool (browser-views.ts) on behalf of the server child:
 *   lifecycle / navigate / exec / input / capture / abort /
 *   read-console / read-network (browser-perception.ts rings) /
 *   dialogs (browser-dialogs.ts beforeunload queue) /
 *   upload (browser-file-upload.ts, files into a page's file chooser).
 *
 * Also wires the per-partition egress guard (browser-partition.ts) to
 * the server's canonical URL policy: wireBrowserEgressEvaluator installs
 * an evaluator that asks the child — over the off-loop worker pipe when
 * one is announced ("lax:browser-egress-endpoint"), else via IPC
 * ("lax:browser-egress-ask") — and FAILS CLOSED: no child, send failure,
 * or a reply slower than the deadline all deny. Policy lives server-side
 * only (server-bridge-egress.ts owns the transports).
 */

import type { ChildProcess } from "child_process";
import type { WebContents } from "electron";

import {
	browserViewTargetId,
	closeBrowserView,
	createBrowserView,
	getBrowserView,
	hideBrowserView,
	listBrowserViews,
	pingBrowserView,
	setBrowserViewBounds,
	setViewAdopted,
	setViewLifecycleObserver,
	type BrowserViewInfo,
} from "./browser-views";
import { autoSurfaceAgentView } from "./browser-ipc";
import { userViewOwner } from "./browser-chat-views";
import { navigateOffersSurface } from "./browser-surface-policy";
import { attachDialogInterception, detachDialogState, handleDialog, listDialogs } from "./browser-dialogs";
import { wireDownloadBridge } from "./browser-downloads-bridge";
import { prepareEmbeddedChromeIdentityForNavigation } from "./embedded-chrome-identity";
import { getHardenedPartitionSession, setEgressEvaluator, SHARED_BROWSER_PARTITION } from "./browser-partition";
import { askServerEgress, resetEgressPipe, setEgressPipeEndpoint, settleEgressAsk } from "./server-bridge-egress";
import {
	attachViewPerception,
	detachViewPerception,
	markAgentNavigation,
	readConsoleEntries,
	readNetworkEntries,
	setBrowserUiEventSink,
} from "./browser-perception";
import { isUserActive, markAgentAction, markAgentInput, showAgentCursor } from "./in-app-browser";
import { dispatchAgentClick, dispatchAgentInput, toElectronInputEvent } from "./browser-agent-input";
import { uploadIntoView } from "./browser-file-upload";
import { inspectInView } from "./browser-inspect";
import { readByProtocol } from "./browser-protocol-read";
import { settleNavigation } from "./navigate-settle";
import { cookieHostsOf, signOutOfHosts } from "./browser-partition-sites";

// Isolated world for agent scripts — never the main world, so page JS
// can't tamper with (or observe) what the agent executes.
const EXEC_ISOLATED_WORLD_ID = 1901;
const NAVIGATE_DEFAULT_TIMEOUT_MS = 25_000;
const CAPTURE_MAX_B64 = 2 * 1024 * 1024; // mirrors PROBE_MAX_SCREENSHOT_B64

// ── Wire types (the server↔desktop contract; re-exported for callers) ─────────
import type {
	BridgeInputEvent,
	BrowserBridgeMessage,
	BrowserLifecycleRequest,
	BrowserNavigateRequest,
} from "./contract/browser-bridge.js";
export { isBrowserBridgeMessage } from "./contract/browser-bridge.js";
export type { BridgeInputEvent, BrowserBridgeMessage, BrowserLifecycleOp } from "./contract/browser-bridge.js";

/** Point the partition egress guard at the server child. Called from
 *  attachServerBridge on every (re)spawn so the closure always holds the
 *  live process; a dead/replaced child fails closed inside the ask. */
export function wireBrowserEgressEvaluator(proc: ChildProcess): void {
	// A (re)spawned child means the OLD child's egress worker — and its pipe —
	// died with it. Drop any pipe connection and revert to the in-loop IPC ask
	// path until the new child announces a fresh endpoint.
	resetEgressPipe();
	setEgressEvaluator((req) => askServerEgress(proc, req));
	// Same (re)spawn moment arms perception (console rings + UI events) and
	// beforeunload-dialog interception on every view's lifecycle.
	setViewLifecycleObserver({
		onViewCreated: (viewId, wc, agentDriven) => {
			attachViewPerception(viewId, wc, agentDriven);
			attachDialogInterception(viewId, wc);
		},
		onViewClosed: (viewId) => {
			detachViewPerception(viewId);
			detachDialogState(viewId);
		},
	});
	setBrowserUiEventSink((msg) => {
		try {
			if (proc.connected && !proc.killed) proc.send(msg);
		} catch {
			/* child gone — UI events are best-effort by contract */
		}
	});
	// Download attribution + terminal-entry push (outbox: flushes backlog now,
	// marks entries reported only when proc.send succeeded).
	wireDownloadBridge((msg) => {
		try {
			return proc.connected && !proc.killed && proc.send(msg);
		} catch {
			return false;
		}
	});
}

// ── Dispatch ─────────
export async function handleBrowserBridgeMessage(proc: ChildProcess, msg: BrowserBridgeMessage): Promise<void> {
	switch (msg.type) {
		case "lax:browser-egress-ask-result": {
			settleEgressAsk(msg.id, msg.allowed === true);
			return;
		}
		case "lax:browser-egress-endpoint": {
			// Announce, not a request: no id, no reply. Hand the worker's pipe
			// to the ask client; asks flow over it while it stays connected.
			if (typeof msg.pipeName === "string" && msg.pipeName !== "") setEgressPipeEndpoint(msg.pipeName);
			return;
		}
		case "lax:browser-abort": {
			// Fire-and-forget by contract: no id, no reply.
			try { requireWebContents(msg.viewId).stop(); } catch { /* view already gone */ }
			return;
		}
		case "lax:browser-lifecycle": {
			reply(proc, "lax:browser-lifecycle-result", msg.id, () => lifecycle(msg));
			return;
		}
		case "lax:browser-navigate": {
			// Navigation, scripts and dialog answers can start a download as surely
			// as a click; each is the agent acting in the view (download routing).
			markAgentAction(msg.viewId);
			reply(proc, "lax:browser-navigate-result", msg.id, () => navigate(msg));
			return;
		}
		case "lax:browser-exec": {
			// Isolated world only (1901) — never the main world. Default runs in
			// the main frame; allFrames aggregates per same-origin frame (see
			// execSameOriginFrames for the Electron 35 subframe limitation).
			markAgentAction(msg.viewId);
			reply(proc, "lax:browser-exec-result", msg.id, async () => ({
				result: msg.allFrames
					? await execSameOriginFrames(requireWebContents(msg.viewId), msg.script)
					: await requireWebContents(msg.viewId).executeJavaScriptInIsolatedWorld(
						EXEC_ISOLATED_WORLD_ID,
						[{ code: msg.script }],
					) as unknown,
			}));
			return;
		}
		case "lax:browser-inspect": {
			reply(proc, "lax:browser-inspect-result", msg.id, async () => ({
				result: await inspectInView(requireWebContents(msg.viewId).debugger, msg.expression, msg.timeoutMs),
			}));
			return;
		}
		case "lax:browser-protocol": {
			reply(proc, "lax:browser-protocol-result", msg.id, async () => ({
				result: await readByProtocol(requireWebContents(msg.viewId).debugger, msg),
			}));
			return;
		}
		case "lax:browser-input": {
			reply(proc, "lax:browser-input-result", msg.id, () => {
				const event = toElectronInputEvent(msg.event);
				if (!event) throw new Error(`unsupported input event type "${(msg.event as { type?: string })?.type}"`);
				// Per A1 the agent is no longer auto-yielded while the user is
				// driving — agent input always dispatches; the user interrupts
				// via the Stop button. The user-active state machine stays wired
				// for attribution (markAgentInput) and the visible agent cursor.
				const wc = requireWebContents(msg.viewId);
				// Bank the attribution token BEFORE dispatch so the event's own
				// before-input-event/focus echo can't arm the user lock.
				markAgentInput(msg.viewId);
				// Never moves OS focus: the user keeps typing in the chat while
				// the agent drives. How keys still land is browser-agent-input.ts.
				dispatchAgentInput(wc, event, (x, y) => showAgentCursor(wc, x, y));
				return {};
			});
			return;
		}
		case "lax:browser-clear-partition": {
			reply(proc, "lax:browser-clear-partition-result", msg.id, () => clearPartition(msg.partition));
			return;
		}
		case "lax:browser-partition-sites": {
			reply(proc, "lax:browser-partition-sites-result", msg.id, () => partitionSites(msg.op, msg.partition, msg.hosts ?? []));
			return;
		}
		case "lax:browser-upload": {
			// The agent handing a file to the page is the agent acting in the
			// view, like a navigate or an exec; a click target is agent input,
			// banked before dispatch for the same reason as the input op.
			markAgentAction(msg.viewId);
			reply(proc, "lax:browser-upload-result", msg.id, async () => {
				const wc = requireWebContents(msg.viewId);
				const outcome = await uploadIntoView(wc.debugger, msg, (x, y) => {
					markAgentInput(msg.viewId);
					dispatchAgentClick(wc, x, y, (cx, cy) => showAgentCursor(wc, cx, cy));
				});
				return { ...outcome };
			});
			return;
		}
		case "lax:browser-dialogs": {
			reply(proc, "lax:browser-dialogs-result", msg.id, () => {
				requireWebContents(msg.viewId); // typed "no browser view" on dead/unknown ids
				if (msg.op !== "list") markAgentAction(msg.viewId);
				return msg.op === "list"
					? { dialogs: listDialogs(msg.viewId) }
					: { handled: handleDialog(msg.viewId, msg.op) };
			});
			return;
		}
		case "lax:browser-read-console": {
			reply(proc, "lax:browser-read-console-result", msg.id, () => {
				requireWebContents(msg.viewId); // typed "no browser view" on a dead/unknown id
				return { entries: readConsoleEntries(msg.viewId) };
			});
			return;
		}
		case "lax:browser-read-network": {
			reply(proc, "lax:browser-read-network-result", msg.id, () => {
				// Network capture is per-partition (session-scoped webRequest) —
				// resolve the view's partition, then read that ring.
				const info = listBrowserViews().find((v) => v.viewId === msg.viewId);
				if (!info) throw new Error(`no browser view "${msg.viewId}"`);
				return { network: readNetworkEntries(info.partition) };
			});
			return;
		}
		case "lax:browser-capture": {
			reply(proc, "lax:browser-capture-result", msg.id, async () => {
				const wc = requireWebContents(msg.viewId);
				// A view with no compositor surface returns an EMPTY image — the
				// server saw "desktop returned no image data" (2026-07-20) — or
				// never returns, and the server gave up at the bridge's 10 s
				// timeout with no image at all. Detached views are parked in a
				// real-size hidden window now (browser-offstage-host.ts); should
				// capturePage still come back empty or not come back within
				// CAPTURE_PAGE_DEADLINE_MS, CDP's Page.captureScreenshot renders
				// the frame regardless of attachment.
				let pngB64 = await capturePageWithin(wc, CAPTURE_PAGE_DEADLINE_MS);
				if (pngB64.length === 0) pngB64 = await captureViaCdp(wc);
				if (pngB64.length > CAPTURE_MAX_B64) throw new Error(`capture exceeds ${CAPTURE_MAX_B64} base64 bytes`);
				return { pngB64 };
			});
			return;
		}
	}
}

/** How long capturePage gets before the CDP fallback takes over: well inside
 *  the server's 10 s bridge timeout (src/browser/bridge-client-contract.ts),
 *  leaving the fallback time to answer. */
export const CAPTURE_PAGE_DEADLINE_MS = 4_000;

/** How long the CDP fallback gets. With capturePage's deadline it still ends
 *  inside the server's 10 s bridge timeout, so a fallback that hangs is
 *  reported as what it is, not as a bare "timed out after 10000ms". */
export const CAPTURE_CDP_DEADLINE_MS = 5_000;

/** capturePage's PNG as base64, or "" when it is empty or not back in time. */
export async function capturePageWithin(wc: Pick<Electron.WebContents, "capturePage">, ms: number): Promise<string> {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<"">((resolve) => { timer = setTimeout(() => resolve(""), ms); });
	try {
		const shot = wc.capturePage().then((img) => img.toPNG().toString("base64")).catch(() => "");
		return await Promise.race([shot, late]);
	} finally {
		clearTimeout(timer);
	}
}

/** Screenshot a DETACHED view via the DevTools protocol. Attaches the
 *  webContents debugger only for the duration of the shot (nothing else in
 *  the app uses wc.debugger); a failure here throws a DESCRIPTIVE error so
 *  the server-side message names the real condition instead of "no image
 *  data". */
async function captureViaCdp(wc: Electron.WebContents): Promise<string> {
	const dbg = wc.debugger;
	const attachedHere = !dbg.isAttached();
	let timer: NodeJS.Timeout | undefined;
	try {
		if (attachedHere) dbg.attach("1.3");
		const late = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error(`CDP screenshot did not answer within ${CAPTURE_CDP_DEADLINE_MS} ms`)), CAPTURE_CDP_DEADLINE_MS);
		});
		const shot = dbg.sendCommand("Page.captureScreenshot", { format: "png" }) as Promise<{ data?: string }>;
		const { data } = await Promise.race([shot, late]);
		if (!data) throw new Error("CDP returned no data");
		return data;
	} catch (e) {
		throw new Error(
			`view is backgrounded (no compositor surface) and the CDP fallback failed: ` +
			`${e instanceof Error ? e.message : String(e)} — surface the view or re-observe instead of capturing`,
		);
	} finally {
		clearTimeout(timer);
		if (attachedHere && dbg.isAttached()) {
			try { dbg.detach(); } catch { /* already gone */ }
		}
	}
}

// Run an op and send "<type>" with { id, ok } + payload; failures become
// { ok: false, error } so a bad op can never take down the bridge listener.
function reply(
	proc: ChildProcess,
	type: string,
	id: number,
	run: () => Promise<Record<string, unknown>> | Record<string, unknown>,
): void {
	void (async () => {
		let payload: Record<string, unknown>;
		try {
			payload = { ok: true, ...(await run()) };
		} catch (e) {
			payload = { ok: false, error: e instanceof Error ? e.message : String(e) };
		}
		try { proc.send({ type, id, ...payload }); } catch { /* child exited */ }
	})();
}

/**
 * allFrames exec: one result per frame reachable in an ISOLATED world,
 * main frame first. Electron 35's WebFrameMain exposes only main-world
 * executeJavaScript — running agent scripts there would let page JS observe
 * or tamper with them, so same-origin subframes are enumerated but SKIPPED
 * (fail closed), never executed in the main world. Same-origin frame content
 * remains reachable today from the main frame's isolated world via
 * contentDocument traversal (how extract.ts collects iframe elements).
 * Revisit when Electron grows a WebFrameMain isolated-world API.
 */
async function execSameOriginFrames(wc: WebContents, script: string): Promise<unknown[]> {
	const results: unknown[] = [
		await wc.executeJavaScriptInIsolatedWorld(EXEC_ISOLATED_WORLD_ID, [{ code: script }]) as unknown,
	];
	const skipped = wc.mainFrame.framesInSubtree
		.filter((frame) => frame !== wc.mainFrame && sameOrigin(frame.url, wc.getURL()))
		.length;
	if (skipped > 0) {
		console.warn(
			`[browser-bridge] allFrames exec: skipped ${skipped} same-origin subframe(s) — ` +
			`no isolated-world exec on WebFrameMain in Electron 35 (fail closed, never main world)`,
		);
	}
	return results;
}

function sameOrigin(a: string, b: string): boolean {
	try { return new URL(a).origin === new URL(b).origin; } catch { return false; }
}

function requireWebContents(viewId: string): WebContents {
	const view = getBrowserView(viewId);
	if (!view || view.webContents.isDestroyed()) throw new Error(`no browser view "${viewId}"`);
	return view.webContents;
}

function lifecycle(msg: BrowserLifecycleRequest): Record<string, unknown> | Promise<Record<string, unknown>> {
	switch (msg.op) {
		case "target":
			return browserViewTargetId(msg.viewId).then((targetId) => ({ targetId }));
		case "create": {
			// Bridge-created views are always agent-driving. They live on the same
			// persistent identity as user-owned views unless the server names a
			// partition (a scheduled job's own profile); createBrowserView refuses
			// one outside the profile namespace. The renderer's own foreground view
			// is created via browser-ipc.ts.
			return { view: createBrowserView(msg.viewId, { partition: msg.partition ?? SHARED_BROWSER_PARTITION, bounds: msg.bounds, agentDriven: true }) };
		}
		case "show":
			// Route through browser-ipc's surfacing path (currentViewId + nav
			// pushes + bounds + Browser-tab raise), NOT raw showBrowserView — so
			// bounds/nav/address-bar follow the agent's new active view. It owns
			// the "follow the agent but never steal a real user page" policy and
			// is robust to a vanished view. The server fires this fire-and-forget
			// on every agent active-tab change (new_tab / switch_tab). sessionId
			// attributes the surface so the anchor follows the SAME session only.
			autoSurfaceAgentView(msg.viewId, msg.sessionId);
			return {};
		case "hide":
			hideBrowserView(msg.viewId);
			return {};
		case "close": {
			// Bridge callers only own the views the bridge created (agentDriven).
			// The renderer's foreground/profile/user views are the USER's — a
			// server-side close of one would yank the page out from under them.
			const info = listBrowserViews().find((v) => v.viewId === msg.viewId);
			if (info && !info.agentDriven) throw new Error(`refusing to close non-agent view ${msg.viewId}`);
			closeBrowserView(msg.viewId);
			return {};
		}
		case "setBounds": {
			if (!msg.bounds) throw new Error("setBounds requires bounds");
			setBrowserViewBounds(msg.viewId, msg.bounds);
			return {};
		}
		case "adopt":
		case "release":
			setViewAdopted(msg.viewId, msg.op === "adopt");
			return {};
		case "ping":
			// userActive lets the server-side pre-exec arbitration (eval-driven
			// mutations bypass the input gate) see the co-drive lock.
			return { ping: { ...pingBrowserView(msg.viewId), userActive: isUserActive(msg.viewId) } };
		case "list":
			// A user view names the chat it belongs to, so an agent is offered
			// only its own chat's tabs to take over (browser-chat-views.ts).
			return {
				views: listBrowserViews().map((v) => {
					const owner = v.agentDriven ? undefined : userViewOwner(v.viewId);
					return owner ? { ...v, ownerSessionId: owner } : v;
				}) satisfies BrowserViewInfo[],
			};
	}
}

// Settle semantics live in navigate-settle.ts (unit-tested there): full load
// settles immediately; a heavy CSR SPA that never quiesces settles shortly
// after dom-ready instead of outrunning the deadline + the server's wedge
// timer (the 2026-07-20 Thrive hang class).
async function navigate(msg: BrowserNavigateRequest): Promise<Record<string, unknown>> {
	const wc = requireWebContents(msg.viewId);
	await prepareEmbeddedChromeIdentityForNavigation(wc);
	return settleNavigation(wc, msg.url, {
		timeoutMs: msg.timeoutMs ?? NAVIGATE_DEFAULT_TIMEOUT_MS,
		// agent nav, even on adopted views — not user activity
		onBeforeLoad: () => markAgentNavigation(msg.viewId),
		onCommitted: () => {
			// The AGENT's page committed → offer the view to the renderer's anchor,
			// before the load settles: a page still loading at the deadline (a
			// login SPA, 2026-12-18) is still the page the user should watch.
			// browser-ipc owns the policy; sessionId SEEDS the per-session anchor —
			// (the first surface is usually a navigate, so a later new_tab/switch has
			// an anchor to follow). A quiet navigate (the user is away from the
			// desktop, browsing from the phone) never surfaces.
			if (navigateOffersSurface(listBrowserViews().find((v) => v.viewId === msg.viewId), msg.quiet)) {
				autoSurfaceAgentView(msg.viewId, msg.sessionId);
			}
		},
	});
}

/**
 * Wipe a profile partition's saved logins on the Electron backend. Fail-safe
 * ORDERING, all in one place so nothing races across the process boundary:
 *   1. navigate every OPEN pool view on this partition to about:blank, so a
 *      live page can't keep authenticated cookies resident in memory and
 *      re-persist them past the clear,
 *   2. THEN session.clearStorageData() flushes cookies + every storage backend
 *      (localStorage/IndexedDB/service workers/cache) for the partition.
 * The renderer/caller reloads afterward; a blanked view just shows about:blank
 * until then. Best-effort per view — a destroyed webContents is skipped.
 */
/** A profile's sign-ins by site (browser-partition-sites.ts). The shared
 *  signed-in profile (no partition named) is listed and never signed out. */
async function partitionSites(op: "list" | "clear", partition: string | undefined, hosts: string[]): Promise<Record<string, unknown>> {
	if (op === "clear" && !partition) throw new Error("the shared signed-in profile is not signed out from here");
	const sess = getHardenedPartitionSession(partition ?? SHARED_BROWSER_PARTITION);
	if (op === "list") return { cookieHosts: await cookieHostsOf(sess.cookies) };
	const cleared = await signOutOfHosts(sess.cookies, (origin) => sess.clearStorageData({ origin }), hosts);
	return { cookieHosts: cleared };
}

async function clearPartition(partition: string): Promise<Record<string, unknown>> {
	for (const info of listBrowserViews()) {
		if (info.partition !== partition) continue;
		const wc = getBrowserView(info.viewId)?.webContents;
		if (wc && !wc.isDestroyed()) await wc.loadURL("about:blank").catch(() => { /* keep clearing */ });
	}
	await getHardenedPartitionSession(partition).clearStorageData();
	return {};
}
