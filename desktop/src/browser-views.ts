/**
 * Local Agent X — Browser view pool
 *
 * WebContentsViews keyed by viewId, each on a hardened per-profile
 * partition (browser-partition.ts). At most ONE view is attached to
 * the main window at a time — showing a view implicitly detaches the
 * previous one. Detached views stay live (still loadable/driveable);
 * only close() destroys them.
 */

import { WebContentsView, type BrowserWindowConstructorOptions, type Rectangle, type WebContents } from "electron";

import { getMainWindow } from "./window";
// The chat overlay lives in browser-chat-overlay.ts; its lifetime is driven
// from here because the pool owns which view is attached.
import { applyChatOverlay, attachChatOverlay, detachChatOverlay, type BrowserChatOverlayState } from "./browser-chat-overlay";
import { getHardenedPartitionSession, setViewTrustResolver, viewWebPreferences } from "./browser-partition";
import { viewTrust } from "./browser-download-routing";
import { rememberClosingView } from "./browser-closing-views";
import { managePopups, type PopupTracker, type TabOpener } from "./browser-view-popups";
import { armCoDrive } from "./in-app-browser";
import { OFFSTAGE_SIZE, parkView, resizeParkedView, unparkView } from "./browser-offstage-host";
import { isAnyChatsCurrentView } from "./browser-chat-views";
import { agentBaseViewId } from "./contract/browser-view-ids";

export interface BrowserViewInfo {
	viewId: string;
	partition: string;
	url: string;
	title: string;
	attached: boolean;
	/** Provenance, set at creation: true when the server's agent-driving bridge
	 *  path created the view (per-(session,profile) view), false when the
	 *  renderer's Browser tab created its own foreground view. Real state, not a
	 *  heuristic — the switcher badges agent-driven views from this. */
	agentDriven: boolean;
}

interface PoolEntry {
	view: WebContentsView;
	/** The view's page, captured at creation: once it is destroyed Electron
	 *  makes `view.webContents` undefined, while this still answers isDestroyed(). */
	wc: WebContents;
	/** The view whose page opened this one as a tab, if one did. */
	openerViewId?: string;
	partition: string;
	bounds: Rectangle;
	agentDriven: boolean;
	popups: PopupTracker;
	/** webContents.id captured at creation — cleanup must not read it off a
	 *  possibly-destroyed webContents. */
	wcId: number;
	/** Monotonic recency for LRU eviction (create / attach / ping). A counter,
	 *  not a clock, so ties never collide and tests stay deterministic. */
	lastActiveSeq: number;
	/** Has REAL geometry been agreed for this view? True from explicit create
	 *  bounds or from a setBrowserViewBounds report (the renderer's measured
	 *  anchor rect — that report IS the negotiation). While false, `bounds` is
	 *  only the DEFAULT_BOUNDS placeholder, so the view attaches HIDDEN. */
	boundsNegotiated: boolean;
}

// Placeholder rect for a view whose geometry has NOT been negotiated yet. It is
// a guess that is correct nowhere, so it must never be painted: setBounds needs
// *some* value at attach time, but whether the view is actually shown is gated
// on entry.boundsNegotiated (see showBrowserView / setBrowserViewBounds).
const DEFAULT_BOUNDS: Rectangle = { x: 0, y: 0, width: 800, height: 600 };

// What an un-negotiated view is ACTUALLY attached with. Zero area produces no
// pixels no matter how Electron treats visibility across addChildView, which
// setVisible(false) alone did not (observed 2026-07-25).
const ZERO_AREA_BOUNDS: Rectangle = { x: 0, y: 0, width: 0, height: 0 };

// Cap on DETACHED, agent-driven views kept alive in the pool. Each live view is
// a full renderer; with per-chat browsers, unbounded background views starve
// the desktop process (the CPU/main-thread contention that expired op leases
// mid-run). Attached and user views are never evicted; the LRU detached agent
// view is closed (recoverably — the server recreates it on the agent's next op)
// when a new agent view would push past the cap.
const MAX_DETACHED_AGENT_VIEWS = 4;
let activityClock = 0;
// Server-notify seam (wired to emitAgentViewClosed in browser-ipc). An evicted
// agent view must reach the server the same way a user ✕-close does, so the
// owning backend marks the tab gone and recreates it lazily.
let agentViewEvictedNotifier: ((viewId: string) => void) | null = null;
export function setAgentViewEvictedNotifier(fn: ((viewId: string) => void) | null): void {
	agentViewEvictedNotifier = fn;
}
// Pane seam (wired by browser-ipc): a user view's link that asks for a new tab
// becomes a pane tab, which only the pane can mint, select and show. Unset,
// such a link opens as a managed popup window.
let paneTabOpener: ((openerViewId: string, options: BrowserWindowConstructorOptions) => WebContents) | null = null;
export function setPaneTabOpener(fn: typeof paneTabOpener): void {
	paneTabOpener = fn;
}
// Agent-tab seam (wired by browser-ipc): told when a page in an agent view
// opened a tab, which the pool has just minted as another agent view of that
// chat. The pane surfaces it and the server adds it to the agent's tabs.
let agentTabOpenedNotifier: ((viewId: string, openerViewId: string) => void) | null = null;
export function setAgentTabOpenedNotifier(fn: typeof agentTabOpenedNotifier): void {
	agentTabOpenedNotifier = fn;
}
let agentTabSeq = 0;
// Ended-page seam (wired by browser-ipc): told when a view left the pool because
// its page ended by itself, so the pane, the chat and the server can follow.
export interface EndedView { viewId: string; agentDriven: boolean; wasAttached: boolean; openerViewId?: string }
let viewEndedNotifier: ((ended: EndedView) => void) | null = null;
export function setViewEndedNotifier(fn: typeof viewEndedNotifier): void {
	viewEndedNotifier = fn;
}

const pool = new Map<string, PoolEntry>();
// webContents.id → agentDriven, for the partition layer's per-request
// user-vs-agent trust question (loopback carve-out + download routing). Only
// pool views are listed — popups and unknown webContents resolve to null,
// which the policies treat as strict. Adoption (server push, mirrored via
// setViewAdopted) flips a user view to "agent" while the agent drives it —
// see viewTrust in browser-download-routing.ts for why.
const wcTrust = new Map<number, boolean>();
const adoptedViews = new Set<string>();
setViewTrustResolver((id) => {
	if (!wcTrust.has(id)) return null;
	return viewTrust(wcTrust.get(id), adoptedViews.has(viewIdForWebContents(id) ?? ""));
});

/** Server-pushed adoption mirror (lifecycle "adopt"/"release"): the agent
 *  took over / let go of a user view. */
export function setViewAdopted(viewId: string, adopted: boolean): void {
	if (adopted) adoptedViews.add(viewId);
	else adoptedViews.delete(viewId);
}

/** Whether an agent is driving this user view right now. */
export function isViewAdopted(viewId: string): boolean {
	return adoptedViews.has(viewId);
}

/** A (re)spawned server child means every old adoption died with its backend
 *  and no "release" will ever arrive — without this, a mid-adoption server
 *  crash left the user's own tab quarantining downloads until it closed. */
export function clearAdoptedViews(): void {
	adoptedViews.clear();
}
let attachedId: string | null = null;
// Minimal pool-change seam: fired on membership changes (create/close) and
// attach flips (show). No payload by design — the consumer re-lists; the pool
// stays ignorant of who is watching.
let poolChangedListener: (() => void) | null = null;

/** Renderer-driven overlay report, forwarded to browser-chat-overlay.ts with
 *  the pool's current attachment bound on. The overlay may only float above an
 *  attached view, and `attachedId` lives here — passing it in keeps this file
 *  the single owner instead of exporting mutable state for two modules to
 *  read. */
export function setBrowserChatOverlay(
	bounds: Rectangle | null,
	state: BrowserChatOverlayState | null,
	url: string | null,
): void {
	applyChatOverlay(bounds, state, url, attachedId);
}

export function setPoolChangedListener(fn: (() => void) | null): void {
	poolChangedListener = fn;
}

/** Per-view lifecycle observation seam — browser-perception.ts registers here
 *  (via server-bridge-browser's wire call) to arm console capture + UI-event
 *  production without the pool importing perception. Same posture as the
 *  pool-change listener: optional, and a throwing observer must never break
 *  view lifecycle. */
export interface ViewLifecycleObserver {
	onViewCreated(viewId: string, wc: WebContents, agentDriven: boolean): void;
	onViewClosed(viewId: string): void;
}

let viewObserver: ViewLifecycleObserver | null = null;

export function setViewLifecycleObserver(obs: ViewLifecycleObserver | null): void {
	viewObserver = obs;
}

function notifyPoolChanged(): void {
	poolChangedListener?.();
}

/** The viewId currently attached to the main window, or null when detached. */
export function getAttachedViewId(): string | null {
	return attachedId;
}

function requireEntry(viewId: string): PoolEntry {
	const entry = pool.get(viewId);
	if (!entry) throw new Error(`no browser view "${viewId}"`);
	return entry;
}

/**
 * Create a pooled view. It is created DETACHED — attaching to the window is a
 * separate, explicit showBrowserView() call. That is exactly what an
 * app-open-but-panel-closed background/cron agent needs: create the view for its
 * (session, profile), drive it (loadURL / co-drive / bridge ops) while it stays
 * hidden, and never call showBrowserView. The webContents is fully live from
 * creation, so no separate headless-window system is required. (Only a fully
 * CLOSED app has no Electron process at all — that case falls to the CDP
 * backend, which now carries the profile's userDataDir.)
 */
export function createBrowserView(
	viewId: string,
	opts: {
		partition: string; bounds?: Rectangle; agentDriven?: boolean;
		/** A page's new-tab open: the options Electron passed `createWindow`,
		 *  carrying the webContents the opener already holds a reference to. */
		openedBy?: BrowserWindowConstructorOptions;
		openerViewId?: string;
	},
): BrowserViewInfo {
	if (pool.has(viewId)) throw new Error(`browser view "${viewId}" already exists`);
	// Harden the partition BEFORE any webContents exists on it, so the
	// first request already runs under the egress/permission stack.
	getHardenedPartitionSession(opts.partition);
	const view = opts.openedBy
		? new WebContentsView(opts.openedBy)
		: new WebContentsView({ webPreferences: viewWebPreferences(opts.partition) });
	if (!opts.openedBy) giveBlankDocument(view.webContents, viewId);
	armCoDrive(viewId, view.webContents);
	// window.open children (popup-mode OAuth lives or dies on these) get the
	// managed discipline: same-partition webPreferences, per-webContents
	// hardening, recursive window-open handling, and a tracked lifetime that
	// ends with the view. Session guards (egress, permissions, downloads)
	// ride the partition and cover them already.
	const popups = managePopups(view.webContents, {
		webPreferences: () => viewWebPreferences(opts.partition),
		tabOpener: () => tabOpenerFor(viewId),
	});
	const entry: PoolEntry = {
		view,
		wc: view.webContents,
		openerViewId: opts.openerViewId,
		partition: opts.partition,
		bounds: opts.bounds ?? { ...DEFAULT_BOUNDS },
		agentDriven: opts.agentDriven === true,
		popups,
		wcId: view.webContents.id,
		lastActiveSeq: ++activityClock,
		boundsNegotiated: opts.bounds !== undefined,
	};
	pool.set(viewId, entry);
	wcTrust.set(entry.wcId, entry.agentDriven);
	entry.wc.on("destroyed", () => dropEndedView(viewId, entry));
	parkView(view, offstageSize(entry));
	try {
		viewObserver?.onViewCreated(viewId, view.webContents, entry.agentDriven);
	} catch {
		/* perception must never break view creation */
	}
	evictDetachedAgentViewsOverCap(viewId);
	notifyPoolChanged();
	return describe(viewId, entry);
}

/** A page can end without closeBrowserView: a sign-in tab calls window.close()
 *  when it is done. Its view leaves the pool the same way as a closed one. Kept,
 *  the dead entry threw in every later listBrowserViews, the once-a-minute rest
 *  check included, and each throw was an error dialog over the desktop
 *  (2026-12-27). A view the app closed is already out of the pool here, and its
 *  id may name a new view by now. */
function dropEndedView(viewId: string, entry: PoolEntry): void {
	if (pool.get(viewId) !== entry) return;
	const wasAttached = attachedId === viewId;
	closeBrowserView(viewId);
	viewEndedNotifier?.({ viewId, agentDriven: entry.agentDriven, wasAttached, openerViewId: entry.openerViewId });
}

/** A view that opens nothing yet still gets a document and its CDP marker.
 *  A tab a page opened is skipped: its opener is already loading it, and the
 *  window.name it was opened with is the page's, not ours to overwrite. */
function giveBlankDocument(wc: WebContents, viewId: string): void {
	// Give the view a document at once. Electron runs executeJavaScript (and the
	// isolated-world variant every page script here uses) only once the page has
	// a URL and has stopped loading; a view that has never loaded anything has
	// neither, so the call waits for a load that never comes. Every action that
	// scanned the page before navigating — the CAPTCHA check `emulate` runs
	// first, a first `snapshot` — hung until the server's 10 s wedge timer
	// (live 2026-10-26, 2026-11-11, 2026-11-13). A later navigate aborts this
	// load, and an abort (-3) is not a navigation failure (navigate-settle.ts).
	wc.loadURL("about:blank").catch(() => { /* superseded by a navigate */ });
	// Stamp a per-view marker on the top frame: the CDP driver (electron-cdp.ts)
	// maps a viewId to its Playwright Page by CDP target id (browserViewTargetId)
	// and reads window.name only when the desktop cannot name the target (DevTools
	// holds the debugger). Fire-and-forget.
	wc.executeJavaScript(`window.name=${JSON.stringify(viewId)}`).catch(() => {});
}

/** The tab opener for a view's new-tab opens, decided at open time. A user
 *  view's opens become pane tabs. An agent view's become agent views of the
 *  same chat, on the same partition: it used to open them as popup windows,
 *  so a link the agent followed on a site put the site in a small separate
 *  window over the app instead of the pane (TurboTax, 2026-12-02). An agent
 *  view whose id names no chat keeps the popup window. */
function tabOpenerFor(viewId: string): TabOpener | null {
	const entry = pool.get(viewId);
	if (!entry) return null;
	if (entry.agentDriven) {
		const base = agentBaseViewId(viewId);
		return base ? (options) => openAgentTab(base, viewId, entry.partition, options) : null;
	}
	const opener = paneTabOpener;
	return opener ? (options) => opener(viewId, options) : null;
}

/** Host a page's new-tab open from an agent view as an agent view of its own
 *  (`<base>-pN`, browser-view-ids.ts). Its opener keeps a reference to it, so a
 *  page that opens a tab and talks to it still works. */
function openAgentTab(base: string, openerViewId: string, partition: string, options: BrowserWindowConstructorOptions): WebContents {
	const viewId = `${base}-p${++agentTabSeq}`;
	createBrowserView(viewId, { partition, agentDriven: true, openedBy: options, openerViewId });
	const contents = requireEntry(viewId).view.webContents;
	agentTabOpenedNotifier?.(viewId, openerViewId);
	return contents;
}

/** Enforce MAX_DETACHED_AGENT_VIEWS: close the least-recently-active detached
 *  agent views until the cap holds. Never touches the attached view, user
 *  views, the just-created `keepId`, or a view some chat's pane is set to show.
 *
 *  That last one is the page the user comes back to. A view is detached
 *  whenever the window is hidden (minimised, covered, screen locked), so an
 *  agent's page that was on screen when the user stepped away was the oldest
 *  detached view the moment a job or another chat opened a few views, and the
 *  pane came back on a blank home tab (2026-11-29, a personal agent's page,
 *  which lives in an agent view because its own sign-ins never borrow the
 *  user's tabs). The cap may then run over by the chats that hold such a page;
 *  every other agent view (another tab, a picture lookup, a finished run) still
 *  goes oldest first. */
function evictDetachedAgentViewsOverCap(keepId: string): void {
	const detachedAgent = [...pool.entries()]
		.filter(([id, e]) => e.agentDriven && id !== attachedId && id !== keepId && !isAnyChatsCurrentView(id))
		.sort((a, b) => a[1].lastActiveSeq - b[1].lastActiveSeq);
	// keepId counts toward the cap but is never itself the eviction target.
	const overflow = detachedAgent.length + 1 - MAX_DETACHED_AGENT_VIEWS;
	for (let i = 0; i < overflow && i < detachedAgent.length; i++) {
		const evictId = detachedAgent[i][0];
		closeBrowserView(evictId);
		try { agentViewEvictedNotifier?.(evictId); } catch { /* child gone — backend closes with the session */ }
	}
}

export function getBrowserView(viewId: string): WebContentsView | undefined {
	return pool.get(viewId)?.view;
}

/**
 * The CDP target id of the view's page, read over the webContents debugger.
 * The server's CDP driver maps the viewId to its Playwright Page by this id:
 * the window.name stamp above is page-writable, so a hostile page could claim
 * another view's id and receive that view's secret fills. The debugger stays
 * attached — detaching would drop the Chrome-identity override riding it.
 */
export async function browserViewTargetId(viewId: string): Promise<string> {
	const wc = requireEntry(viewId).view.webContents;
	if (!wc.debugger.isAttached()) wc.debugger.attach("1.3");
	const { targetInfo } = (await wc.debugger.sendCommand("Target.getTargetInfo")) as { targetInfo: { targetId: string } };
	return targetInfo.targetId;
}

/** Attach to the main window (detaching whichever view was attached). */
export function showBrowserView(viewId: string): void {
	const entry = requireEntry(viewId);
	const win = getMainWindow();
	if (!win || win.isDestroyed()) throw new Error("main window not available");
	if (attachedId && attachedId !== viewId) {
		const prev = pool.get(attachedId);
		if (prev) {
			win.contentView.removeChildView(prev.view);
			parkView(prev.view, offstageSize(prev));
		}
		attachedId = null;
	}
	unparkView(entry.view);
	const flipped = attachedId !== viewId;
	// Order is load-bearing: addChildView paints IMMEDIATELY, so geometry must be
	// on the view BEFORE it joins the tree (attachChatOverlay does the same).
	//
	// An un-negotiated view attaches with a ZERO-AREA rect. setVisible(false) is
	// kept as a hint but is NOT the mechanism — it did not survive addChildView
	// on Electron 35 (observed 2026-07-25: the page painted at the placeholder
	// anyway). Zero area cannot produce pixels under any visibility semantics,
	// so geometry is the guarantee.
	//
	// There is deliberately NO timed "reveal it anyway" fallback. One existed and
	// WAS the bug it was meant to guard against: the renderer can take seconds to
	// report (6.3s measured), the timer fired at 2s, and the only rect it had to
	// reveal at was the DEFAULT_BOUNDS placeholder — so it painted the page at
	// 800x600 in the window corner and left it there until the real rect landed.
	// A fallback that can only guess is worse than no fallback: an un-negotiated
	// view simply stays zero-area, which is invisible, not a black hole — the
	// view is attached and live, and the DOM panel is what the user actually
	// sees until real geometry arrives.
	entry.view.setBounds(entry.boundsNegotiated ? entry.bounds : ZERO_AREA_BOUNDS);
	entry.view.setVisible(entry.boundsNegotiated);
	win.contentView.addChildView(entry.view);
	attachedId = viewId;
	entry.lastActiveSeq = ++activityClock; // showing a view is activity (LRU)
	attachChatOverlay(attachedId);
	if (flipped) notifyPoolChanged();
}

/**
 * Make a view the one on screen, but only while the pane is showing (a view is
 * attached). With the pane closed nothing attaches: the view is the pane's
 * current one and the next set-visible(true) shows it. Every retarget (a tab
 * switch, an agent surfacing a page, a new tab) goes through here; only the
 * renderer's set-visible attaches from nothing. A tab switch that attached
 * unconditionally painted an agent's page over a closed panel, at whatever
 * size the pane last reported, until something else re-synced (2026-11-25).
 * Returns whether it attached.
 */
export function showBrowserViewIfPaneShowing(viewId: string): boolean {
	if (attachedId === null) return false;
	showBrowserView(viewId);
	return true;
}

/** Take whatever view is on screen off it — not "the current view", which can
 *  differ from the attached one after a retarget. */
export function hideAttachedBrowserView(): void {
	if (attachedId !== null) hideBrowserView(attachedId);
}

/** Detach from the main window. The view stays live in the pool. */
export function hideBrowserView(viewId: string): void {
	const entry = requireEntry(viewId);
	if (attachedId !== viewId) return;
	const win = getMainWindow();
	if (win && !win.isDestroyed()) win.contentView.removeChildView(entry.view);
	detachChatOverlay();
	attachedId = null;
	if (!entry.wc.isDestroyed()) parkView(entry.view, offstageSize(entry));
}

/** The size a detached view renders at offstage: its pane rect once one was
 *  negotiated (so a screenshot matches what the pane shows), else the default. */
function offstageSize(entry: PoolEntry): { width: number; height: number } {
	return entry.boundsNegotiated ? { width: entry.bounds.width, height: entry.bounds.height } : OFFSTAGE_SIZE;
}

export function setBrowserViewBounds(viewId: string, bounds: Rectangle): void {
	const entry = requireEntry(viewId);
	// A collapsed pane reports a zero-area rect. It hides an attached view, but
	// it is no geometry: kept as the view's size, every later offstage park
	// rendered at 1x1 and each screenshot came back a speck.
	if (bounds.width <= 0 || bounds.height <= 0) {
		if (attachedId === viewId) entry.view.setBounds(bounds);
		return;
	}
	entry.bounds = bounds;
	// The renderer reporting its measured anchor rect IS the negotiation.
	const firstNegotiation = !entry.boundsNegotiated;
	entry.boundsNegotiated = true;
	if (attachedId !== viewId) {
		resizeParkedView(entry.view, offstageSize(entry));
		return;
	}
	entry.view.setBounds(bounds);
	if (firstNegotiation) entry.view.setVisible(true); // real geometry — safe to paint
}

export function closeBrowserView(viewId: string): void {
	const entry = requireEntry(viewId);
	if (attachedId === viewId) hideBrowserView(viewId);
	unparkView(entry.view);
	entry.popups.closeAll();
	try {
		// Observed BEFORE the webContents dies so listener cleanup still has a
		// live target; also frees the view's console ring (no leak on close).
		viewObserver?.onViewClosed(viewId);
	} catch {
		/* perception must never break view teardown */
	}
	if (!entry.wc.isDestroyed()) {
		// Its page can still send while it unloads, after the entry below is gone.
		rememberClosingView(viewId, entry.wcId, entry.wc);
		entry.wc.close();
	}
	pool.delete(viewId);
	wcTrust.delete(entry.wcId);
	adoptedViews.delete(viewId);
	notifyPoolChanged();
}

/** Liveness probe: does the view exist and is its renderer alive? Carries the
 *  view's layout bounds so the server's observation pipeline labels
 *  inViewport against the REAL pane size instead of a 1280×800 default
 *  (entry.bounds is the stored intent — applied on attach, valid while
 *  detached too). */
export function pingBrowserView(viewId: string): { ok: boolean; url?: string; title?: string; bounds?: { width: number; height: number } } {
	const entry = pool.get(viewId);
	if (!entry || entry.wc.isDestroyed()) return { ok: false };
	entry.lastActiveSeq = ++activityClock; // agent driving a detached view keeps it off the LRU chopping block
	return {
		ok: true,
		url: entry.wc.getURL(),
		title: entry.wc.getTitle(),
		bounds: { width: entry.bounds.width, height: entry.bounds.height },
	};
}

export function listBrowserViews(): BrowserViewInfo[] {
	return [...pool.entries()].map(([viewId, entry]) => describe(viewId, entry));
}

/** Reverse lookup: the pool viewId owning a webContents id, or null. The egress
 *  evaluator uses it to attribute a request's webContents to its view so the
 *  server can resolve the owning session for the taint scan. Matches the cached
 *  wcId (stable for the entry's life); a destroyed view is skipped. */
export function viewIdForWebContents(webContentsId: number): string | null {
	for (const [viewId, entry] of pool) {
		if (entry.wcId === webContentsId && !entry.wc.isDestroyed()) return viewId;
	}
	return null;
}

function describe(viewId: string, entry: PoolEntry): BrowserViewInfo {
	const { wc } = entry;
	const alive = !wc.isDestroyed();
	return {
		viewId,
		partition: entry.partition,
		url: alive ? wc.getURL() : "",
		title: alive ? wc.getTitle() : "",
		attached: attachedId === viewId,
		agentDriven: entry.agentDriven,
	};
}
