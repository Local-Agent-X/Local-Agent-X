/** Canonical server→desktop browser bridge. Container callers use the
 * authenticated relay, whose parent re-enters the same request seam. */

import { createLogger } from "../logger.js";
import { DESKTOP_ENV } from "../desktop-contract/env.js";
import { answerEgressAsk } from "./bridge-egress.js";
import { isBrowserOffScreen } from "./off-screen-sessions.js";
import { browserContainerRelayActivated, relayBrowserAbort, relayBrowserRequest, type BrowserRelayRequest } from "./container-bridge-relay.js";
import { startEgressWorkerHost } from "./egress-worker-host.js";
import {
	handleAgentTabOpened,
	handleAgentViewClosed,
	handleBrowserDownloadEvent,
	handleBrowserUiEvent,
	type BridgeConsoleEntry,
	type BridgeNetworkEntry,
} from "./bridge-perception.js";
import { bridgeDeadlineLabel, bridgeElapsedMs, bridgeRemainingMs } from "./bridge-deadline.js";
import {
	BridgeDeadlineError, BridgeOutdatedError,
	BridgeOpError, BridgeTimeoutError, BridgeUnavailableError, BridgeViewClosedError,
	CAPTURE_TIMEOUT_MS, CLEAR_PARTITION_TIMEOUT_MS, EXEC_TIMEOUT_MS, INPUT_TIMEOUT_MS,
	LIFECYCLE_TIMEOUT_MS, NAVIGATE_DESKTOP_TIMEOUT_MS, NAVIGATE_REPLY_GRACE_MS, UPLOAD_TIMEOUT_MS,
	RESULT_TYPES,
	type BridgeInputEvent, type BridgeReply, type BridgeRect, type BrowserInputResult,
	type BrowserLifecycleOp, type BrowserLifecycleResult, type BrowserNavigateResult,
	type BrowserReadMethod, type BrowserUploadRequest, type InAppDialogSummary, type InspectionReply, type UserActiveResult,
} from "./bridge-client-contract.js";

export {
	BridgeDeadlineError,
	BridgeOpError, BridgeTimeoutError, BridgeUnavailableError, BridgeViewClosedError,
	CAPTURE_TIMEOUT_MS, CLEAR_PARTITION_TIMEOUT_MS, EXEC_TIMEOUT_MS, INPUT_TIMEOUT_MS,
	LIFECYCLE_TIMEOUT_MS, NAVIGATE_DESKTOP_TIMEOUT_MS, NAVIGATE_REPLY_GRACE_MS, UPLOAD_TIMEOUT_MS,
} from "./bridge-client-contract.js";
export type {
	BridgeInputEvent, BridgeInputModifier, BridgeKeyEvent, BridgeMouseEvent,
	BridgeMouseWheelEvent, BridgePingResult, BridgeRect, BrowserInputResult,
	BrowserLifecycleOp, BrowserLifecycleResult, BrowserNavigateResult,
	BrowserUploadRequest, BrowserViewInfo, InAppDialogSummary, UserActiveResult,
} from "./bridge-client-contract.js";

const logger = createLogger("browser-bridge");

export function isUserActiveResult(result: BrowserInputResult): result is UserActiveResult {
	return result?.userActive === true;
}

// ── Correlation state ─────────
interface PendingOp {
	op: string;
	viewId: string;
	settle: (reply: BridgeReply) => void;
	rejectClosed: () => void;
}

let seq = 0;
const pendingOps = new Map<number, PendingOp>();
let listenerAttached = false;

export function browserBridgeAvailable(): boolean {
	return browserContainerRelayActivated() || desktopBrowserBridgeAvailable();
}

const desktopBrowserBridgeAvailable = (): boolean => process.env[DESKTOP_ENV.BRIDGE] === "1" && typeof process.send === "function";

/** An app from before it listed its messages knows every one but this. */
const NOT_BEFORE_THE_LIST = "lax:browser-protocol";
const desktopAnswers = (type: string): boolean => {
	const listed = process.env[DESKTOP_ENV.BROWSER_MESSAGES];
	return listed === undefined ? type !== NOT_BEFORE_THE_LIST : listed.split(",").includes(type);
};

function ensureListener(): void {
	if (listenerAttached) return;
	listenerAttached = true;
	process.on("message", (msg: BridgeReply & { url?: string; method?: string; pageUrl?: string; body?: string; viewId?: string }) => {
		if (!msg || typeof msg.type !== "string") return;
		if (msg.type === "lax:browser-egress-ask") {
			if (typeof msg.id !== "number" || typeof msg.url !== "string") return;
			answerEgressAsk({
				id: msg.id,
				url: msg.url,
				method: typeof msg.method === "string" ? msg.method : undefined,
				pageUrl: typeof msg.pageUrl === "string" ? msg.pageUrl : undefined,
				body: typeof msg.body === "string" ? msg.body : undefined,
				viewId: typeof msg.viewId === "string" ? msg.viewId : undefined,
			});
			return;
		}
		if (msg.type === "lax:browser-ui-event") {
			// Desktop-initiated, fire-and-forget (no id) → ui:browser bus (bridge-perception.ts).
			handleBrowserUiEvent(msg as unknown as Record<string, unknown>);
			return;
		}
		if (msg.type === "lax:browser-download-event") {
			// Desktop-initiated, fire-and-forget → canonical download ingest.
			handleBrowserDownloadEvent(msg as unknown as Record<string, unknown>);
			return;
		}
		if (msg.type === "lax:browser-agent-view-closed") {
			// User closed an agent view from the tab strip. Reject its pending
			// ops NOW (they'd otherwise run to their timeout against a dead
			// view), then let the owning backend mark the tab for recreation.
			if (typeof msg.viewId === "string" && msg.viewId !== "") {
				rejectPendingForView(msg.viewId, -1);
				handleAgentViewClosed(msg as unknown as Record<string, unknown>);
			}
			return;
		}
		if (msg.type === "lax:browser-agent-tab-opened") {
			// A page in an agent view opened a tab, now an agent view of its own.
			handleAgentTabOpened(msg as unknown as Record<string, unknown>);
			return;
		}
		if (!RESULT_TYPES.has(msg.type)) return;
		const entry = pendingOps.get(msg.id);
		if (entry) entry.settle(msg);
	});
}

/** Arm the reverse egress-ask channel (and reply correlation) without
 *  issuing an op. Wire this once at server boot when running under the
 *  desktop; harmless no-op elsewhere. Also boots the off-loop egress worker
 *  (egress-worker-host.ts) and announces its pipe endpoint to the desktop —
 *  the in-loop ask branch above STAYS armed as the fallback path (the desktop
 *  uses it until it connects, and whenever the worker is down). */
export function initBrowserBridgeClient(): void {
	if (!desktopBrowserBridgeAvailable()) return;
	ensureListener();
	startEgressWorkerHost((pipeName) => {
		// Re-announced on every worker (re)boot — each spawn mints a new name.
		try {
			process.send!({ type: "lax:browser-egress-endpoint", pipeName });
		} catch (e) {
			logger.warn(`[browser-bridge] egress-endpoint announce failed: ${(e as Error).message}`);
		}
	});
}

/** Reject every pending op addressed to viewId (except `exceptId`, the
 *  in-flight close itself) so callers don't hang until their timeout. */
function rejectPendingForView(viewId: string, exceptId: number): void {
	for (const [id, entry] of pendingOps) {
		if (id !== exceptId && entry.viewId === viewId) entry.rejectClosed();
	}
}

function request(
	op: string,
	viewId: string,
	message: Record<string, unknown>,
	timeoutMs: number,
): Promise<BridgeReply> {
	// Clamp every op to what is left of the ACTION's budget. One action issues
	// several ops in sequence; without this their fixed timeouts sum past the
	// tool budget and the innermost rejection is the one the model reads.
	// See bridge-deadline.ts.
	const remaining = bridgeRemainingMs();
	if (remaining !== null) {
		const label = bridgeDeadlineLabel() ?? "action";
		if (remaining <= 0) {
			return Promise.reject(new BridgeDeadlineError(op, viewId, label, bridgeElapsedMs()));
		}
		if (remaining < timeoutMs) {
			const deadlineTimeout = remaining;
			const attempt = browserContainerRelayActivated()
				? relayBrowserRequest({ op, viewId, message, timeoutMs: deadlineTimeout }) as Promise<BridgeReply>
				: requestDesktopBrowserBridge({ op, viewId, message, timeoutMs: deadlineTimeout });
			// The op was cut short by the action's budget, not by its own
			// ceiling — report the budget, so the number names the real wait.
			return attempt.catch((e: unknown) => {
				if (e instanceof BridgeTimeoutError) throw new BridgeDeadlineError(op, viewId, label, bridgeElapsedMs());
				throw e;
			});
		}
	}
	if (browserContainerRelayActivated()) {
		return relayBrowserRequest({ op, viewId, message, timeoutMs }) as Promise<BridgeReply>;
	}
	return requestDesktopBrowserBridge({ op, viewId, message, timeoutMs });
}

export function requestDesktopBrowserBridge(request: BrowserRelayRequest): Promise<BridgeReply> {
	const { op, viewId, message, timeoutMs } = request;
	if (!desktopBrowserBridgeAvailable()) return Promise.reject(new BridgeUnavailableError(op));
	if (!desktopAnswers(String(message.type))) return Promise.reject(new BridgeOutdatedError(op));
	ensureListener();
	const id = ++seq;
	return new Promise<BridgeReply>((resolve, reject) => {
		let timer: ReturnType<typeof setTimeout>;
		const finish = (fn: () => void) => { clearTimeout(timer); pendingOps.delete(id); fn(); };
		pendingOps.set(id, {
			op,
			viewId,
			settle: (reply) => finish(() => {
				// ok:false + userActive is the co-drive human-priority refusal —
				// a status outcome, and ONLY the input op is defined to carry it;
				// on any other op the flag is garbage and stays a failure.
				if (!reply.ok && !(op === "input" && reply.userActive === true)) reject(new BridgeOpError(op, viewId, reply.error ?? "unknown error"));
				else resolve(reply);
			}),
			rejectClosed: () => finish(() => reject(new BridgeViewClosedError(op, viewId))),
		});
		timer = setTimeout(() => finish(() => reject(new BridgeTimeoutError(op, viewId, timeoutMs))), timeoutMs);
		try {
			process.send!({ ...message, id });
		} catch (e) {
			finish(() => reject(new BridgeOpError(op, viewId, `send failed: ${(e as Error).message}`)));
			return;
		}
		// A close in flight means every other op on this view is doomed to
		// time out against a destroyed webContents — reject them now.
		if (op === "lifecycle:close") rejectPendingForView(viewId, id);
	});
}

// ── Public ops ─────────
export async function browserLifecycle(
	op: BrowserLifecycleOp,
	viewId: string,
	opts?: { bounds?: BridgeRect; sessionId?: string; partition?: string },
): Promise<BrowserLifecycleResult> {
	// sessionId rides the "show" op so the desktop anchors the surface to THIS
	// session (browser-surface-policy per-session anchor); ignored by other ops.
	// partition rides "create": the profile the new view lives on.
	const reply = await request(`lifecycle:${op}`, viewId, { type: "lax:browser-lifecycle", op, viewId, bounds: opts?.bounds, sessionId: opts?.sessionId, ...(opts?.partition ? { partition: opts.partition } : {}) }, LIFECYCLE_TIMEOUT_MS);
	return { view: reply.view, views: reply.views, ping: reply.ping, ...(typeof reply.targetId === "string" ? { targetId: reply.targetId } : {}) };
}

export async function browserNavigate(viewId: string, url: string, sessionId?: string): Promise<BrowserNavigateResult> {
	// sessionId lets the desktop navigate-onCommitted SEED this session's anchor —
	// the first surface is usually a navigate, so a later new_tab/switch follows.
	// quiet: the session browses off screen (off-screen-sessions.ts) — the
	// desktop must not surface the view when the page commits.
	const quiet = isBrowserOffScreen(sessionId);
	const reply = await request("navigate", viewId, { type: "lax:browser-navigate", viewId, url, timeoutMs: NAVIGATE_DESKTOP_TIMEOUT_MS, sessionId, ...(quiet ? { quiet } : {}) }, NAVIGATE_DESKTOP_TIMEOUT_MS + NAVIGATE_REPLY_GRACE_MS);
	return { url: reply.url ?? "", title: reply.title ?? "", ...(typeof reply.status === "number" ? { status: reply.status } : {}) };
}

/** Read the view's bounded console ring (desktop browser-perception.ts). */
export async function browserReadConsole(viewId: string): Promise<BridgeConsoleEntry[]> {
	const reply = await request("read-console", viewId, { type: "lax:browser-read-console", viewId }, LIFECYCLE_TIMEOUT_MS);
	return Array.isArray(reply.entries) ? reply.entries : [];
}

/** Read the view's partition-scoped network ring + in-flight counter. */
export async function browserReadNetwork(viewId: string): Promise<{ entries: BridgeNetworkEntry[]; inFlight: number }> {
	const reply = await request("read-network", viewId, { type: "lax:browser-read-network", viewId }, LIFECYCLE_TIMEOUT_MS);
	const net = reply.network;
	return { entries: Array.isArray(net?.entries) ? net.entries : [], inFlight: typeof net?.inFlight === "number" ? net.inFlight : 0 };
}

/** Dialog queue ops: list pending, or accept/dismiss the next queued entry
 *  (handled: null when nothing was pending). */
export async function browserDialogs(
	viewId: string,
	op: "list" | "accept" | "dismiss",
): Promise<{ dialogs: InAppDialogSummary[]; handled: InAppDialogSummary | null }> {
	const reply = await request(`dialogs:${op}`, viewId, { type: "lax:browser-dialogs", viewId, op }, LIFECYCLE_TIMEOUT_MS);
	return {
		dialogs: Array.isArray(reply.dialogs) ? reply.dialogs : [],
		handled: reply.handled ?? null,
	};
}

/** Runs `script` in the view's ISOLATED world (the only supported world —
 *  main-world execution is deliberately not offered by the desktop side).
 *  `allFrames: true` aggregates per same-origin frame (main frame first);
 *  frames unreachable in an isolated world are skipped fail-closed. */
export async function browserExec(
	viewId: string,
	script: string,
	opts?: { world?: "isolated"; allFrames?: boolean },
): Promise<unknown> {
	const reply = await request(
		"exec",
		viewId,
		{
			type: "lax:browser-exec",
			viewId,
			script,
			world: opts?.world ?? "isolated",
			allFrames: opts?.allFrames === true,
		},
		EXEC_TIMEOUT_MS,
	);
	return reply.result;
}

/** Run `expression` in the view with side effects refused by Chromium; for a
 *  script the model wrote (inspect-script.ts). */
export async function browserInspect(viewId: string, expression: string, timeoutMs: number): Promise<InspectionReply> {
	const reply = await request("inspect", viewId, { type: "lax:browser-inspect", viewId, expression, timeoutMs }, EXEC_TIMEOUT_MS);
	return (reply.result ?? {}) as InspectionReply;
}

/** One DevTools protocol read in the view, for what a script in its main frame
 *  can't see (page-protocol.ts). `frameId`: a frame in a process of its own. */
export async function browserProtocol(viewId: string, method: BrowserReadMethod, params: Record<string, unknown>, frameId?: string): Promise<unknown> {
	const reply = await request("protocol", viewId, { type: "lax:browser-protocol", viewId, method, params, ...(frameId ? { frameId } : {}) }, EXEC_TIMEOUT_MS);
	return reply.result;
}

/** Dispatch one input event. Resolves { userActive: true } — WITHOUT the
 *  event having been sent — when the human is driving the view; resolves
 *  undefined when the event was dispatched (unchanged from the B1 shape). */
export async function browserInput(viewId: string, event: BridgeInputEvent): Promise<BrowserInputResult> {
	const reply = await request("input", viewId, { type: "lax:browser-input", viewId, event }, INPUT_TIMEOUT_MS);
	return reply.userActive === true ? { userActive: true } : undefined;
}

/** Hand already-confined local files to the page's file chooser: into the
 *  input stamped `mark`, or through the chooser a real click at the target
 *  point opens (desktop/src/browser-file-upload.ts). Resolves how the files
 *  got in; rejects with the desktop's reason when they did not. */
export async function browserUpload(
	viewId: string,
	upload: Pick<BrowserUploadRequest, "files" | "mark" | "target">,
): Promise<"input" | "chooser" | undefined> {
	const reply = await request("upload", viewId, { type: "lax:browser-upload", viewId, ...upload }, UPLOAD_TIMEOUT_MS);
	return reply.uploadedVia;
}

/** Returns the view's current paint as a base64 PNG. */
export async function browserCapture(viewId: string): Promise<string> {
	const reply = await request("capture", viewId, { type: "lax:browser-capture", viewId }, CAPTURE_TIMEOUT_MS);
	if (typeof reply.pngB64 !== "string" || reply.pngB64.length === 0) {
		throw new BridgeOpError("capture", viewId, "desktop returned no image data");
	}
	return reply.pngB64;
}

/**
 * Wipe a profile partition's saved logins (cookies + all storage) on the
 * Electron backend. The desktop enforces the fail-safe ordering INSIDE one
 * handler — every open view on the partition navigates to about:blank FIRST,
 * then session.clearStorageData() runs — so no in-memory cookie of a live
 * page survives (a cross-process navigate/clear would race). Fails closed
 * off-desktop: the caller treats BridgeUnavailableError as "no Electron
 * store to clear" and still wipes the CDP userDataDir twin. The `partition`
 * doubles as the correlation label for typed errors.
 */
export async function browserClearPartition(partition: string): Promise<void> {
	await request("clear-partition", partition, { type: "lax:browser-clear-partition", partition }, CLEAR_PARTITION_TIMEOUT_MS);
}

/** The hosts holding a cookie on a profile: `partition`, or the shared
 *  signed-in profile when absent (desktop browser-partition-sites.ts). */
export async function browserPartitionCookieHosts(partition?: string): Promise<string[]> {
	const label = partition ?? "shared";
	const reply = await request("partition-sites", label, { type: "lax:browser-partition-sites", op: "list", ...(partition ? { partition } : {}) }, CLEAR_PARTITION_TIMEOUT_MS);
	return reply.cookieHosts ?? [];
}

/** Sign one profile out of these hosts (each host and everything under it).
 *  Resolves the hosts that were signed out. Never the shared profile. */
export async function browserPartitionSignOut(partition: string, hosts: string[]): Promise<string[]> {
	const reply = await request("partition-sites", partition, { type: "lax:browser-partition-sites", op: "clear", partition, hosts }, CLEAR_PARTITION_TIMEOUT_MS);
	return reply.cookieHosts ?? [];
}

/** Fire-and-forget: stop the view's in-flight load. No id, no reply. */
export function browserAbort(viewId: string): void {
	if (browserContainerRelayActivated()) {
		void relayBrowserAbort(viewId).catch(error => logger.warn(`[browser-bridge] relay abort failed (viewId=${viewId}): ${(error as Error).message}`));
		return;
	}
	browserAbortDesktop(viewId);
}

export function browserAbortDesktop(viewId: string): void {
	if (!desktopBrowserBridgeAvailable()) return;
	try {
		process.send!({ type: "lax:browser-abort", viewId });
	} catch (e) {
		logger.warn(`[browser-bridge] abort send failed (viewId=${viewId}): ${(e as Error).message}`);
	}
}
