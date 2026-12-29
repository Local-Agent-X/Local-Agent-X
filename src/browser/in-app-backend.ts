/**
 * ElectronInAppBackend — BrowserBackend #2: drives an embedded desktop
 * WebContentsView (desktop/src/browser-views.ts) through the B1 bridge
 * (bridge-client.ts) instead of external Chrome over CDP/Playwright.
 *
 * Canonical layering is preserved: observation refs/diffs/formatting stay in
 * ObservationRegistry, in-page extraction stays in extract.ts, output shaping
 * stays in page-ops.ts — all reached through the BridgeObservePage adapter
 * (in-app-observe.ts), so both backends share one observation pipeline and
 * the tool layer sees identical result shapes.
 *
 * Scope:
 *   - navigation (real HTTP status when the desktop observed one), observe/
 *     snapshot/fingerprint, page reads, screenshot, evaluate (guarded),
 *     lifecycle — implemented.
 *   - tabs (chunk B): real multi-view tabs (in-app-tabs.ts); `tabs` also lists
 *     the user's own views and switch_tab ADOPTS one (driven, never closed).
 *   - click/fill/select (by SELECTOR): simple isolated-world DOM-eval versions.
 *   - clickByRef/fillByRef/clickByText/scroll (A2): resolution chain over real
 *     input events (browserInput synthetic-cursor path), in in-app-actions.ts.
 *   - readConsole/readNetwork (chunk E): desktop perception rings, active tab.
 *   - screenshot: KB1 credential-focus guard blocks capture while a password
 *     field is focused in the co-driven view. The gate + the perception and
 *     dialog passthroughs live in in-app-page-io.ts (stateless bridge reads).
 *   - dialogs (chunk F): beforeunload interception via the desktop queue
 *     (browser-dialogs.ts); alert/confirm/prompt have no Electron hook.
 *   - downloads (chunk F): the desktop pushes finished quarantine entries
 *     into the canonical downloads.ts records; list/approve/release delegate.
 */

import { checkTakenAt, controlAtSelector, type SelectorAnswer } from "./selector-control.js";
import { readInTime, type ControlFacts } from "./control-facts.js";
import { reportPress } from "./single-press.js";
import { ObservationRegistry, type BrowserObservation } from "./observation.js";
import {
	acceptDialogInApp,
	captureScreenshotInApp,
	dismissDialogInApp,
	IN_APP_ENGINE,
	IN_APP_NO_DIALOG,
	readConsoleInApp,
	readNetworkInApp,
	readResponseInApp,
} from "./in-app-page-io.js";
import {
	closeOwnedTabs,
	dropTabsForWedgeRecovery,
	ensureTabView,
	navigationReport,
	noteTabClosedExternally,
	probeTabAfterWedge,
	refreshTabState,
	rollbackFailedNewTab,
	TabList,
	type InAppTab,
} from "./in-app-tabs.js";
import { closeMergedTab, formatTabsListing, surfaceActiveTab, switchMergedTab } from "./in-app-tab-merge.js";
import { injectTokenIfLocal } from "./auth-context.js";
import { safeHost } from "./redirect.js";
import { EvaluateBlockedError, scanEvaluateScript, sensitivePageStub } from "./guards.js";
import { formatRecentDownloads, getDownloadApprovalBinding, releasedDownload, releaseQuarantinedDownload, type DownloadApprovalBinding, type ReleasedDownload } from "./downloads.js";
import { fingerprintPage } from "./interactions.js";
import { INSPECT_COMPUTE_MS, inspectScript } from "./inspect-script.js";
import { browserInspect } from "./bridge-client.js";
import {
	evaluateScript,
	extractTextFrom,
	listTabs as listTabsOp,
	pageInfo,
	type ScreenshotResult,
} from "./page-ops.js";
import { navigateInAppView } from "./in-app-navigate.js";
import { execChecked, type BridgePageState } from "./in-app-observe.js";
import {
	clickRefInApp,
	clickWordsInApp,
	controlByTextInApp,
	fillRefInApp,
	type InAppActionContext,
} from "./in-app-actions.js";
import { scrollInApp } from "./in-app-scroll.js";
import { relayInputInApp, type RelayedInput } from "./relayed-input.js";
import { pressKeyInApp, type KeyPress, type PressLook } from "./key-press.js";
import { uploadRefInApp } from "./in-app-upload.js";
import { clickSelectorOrTextFallback, fillSelectorInApp, selectOptionInApp } from "./in-app-selector-actions.js";
import type { DurableRef } from "./observation-types.js";
import type { BrowserBackend, ControlSought, InteractionResult, ScrollOptions } from "./backend.js";
import { controlInFocus } from "./press-guard.js";
import type { BrowserEngine } from "./launcher.js";
import type { Page } from "playwright";
import { createInAppSecretOps, type SecretBrowserOps } from "./secret-ops.js";

// ── Backend ─────────
// (EvaluateBlockedError lives in guards.ts, beside the scan that triggers it.)

export class ElectronInAppBackend implements BrowserBackend {
	/** All per-view state lives in the tabs; the first tab keeps the legacy
	 *  `view-<sessionId>-main` id so prior sessions' views get adopted
	 *  by ensureView's "already exists" path. */
	private readonly tabs: TabList;

	constructor(
		private readonly sessionId: string,
		viewId: string,
		/** The partition the session's views live on; the shared signed-in
		 *  profile when undefined (instance.ts picks it from the session's
		 *  registered browser profile). */
		readonly partition?: string,
	) {
		this.tabs = new TabList(viewId, partition);
	}

	// ── Active-tab accessors (every action routes through the active tab) ──
	private get activeTab(): InAppTab {
		return this.tabs.active;
	}

	private get state(): BridgePageState {
		return this.activeTab.state;
	}

	private get page(): Page {
		return this.activeTab.page;
	}

	private get viewId(): string {
		return this.activeTab.viewId;
	}
	// ── Identity / state ──

	getCurrentUrl(): string {
		return this.state.url;
	}

	isActive(): boolean {
		return this.activeTab.created && !this.activeTab.closed;
	}

	// ── View lifecycle plumbing (per-tab implementations in in-app-tabs.ts) ──

	private ensureView(tab: InAppTab = this.activeTab): Promise<void> {
		return ensureTabView(tab);
	}

	private refreshState(tab: InAppTab = this.activeTab): Promise<void> {
		return refreshTabState(tab);
	}

	// ── Navigation / observation ──

	async navigate(url: string, _engine?: BrowserEngine): Promise<string> {
		url = injectTokenIfLocal(url);
		const requestedHost = safeHost(url);
		this.activeTab.lastUrl = ""; // this call supplies the URL — never reload a preserved one
		await this.ensureView();
		// Native page.goto when a real CDP-backed Page exists, else the bridge —
		// egress enrichment is driver-agnostic (in-app-navigate.ts).
		const result = await navigateInAppView(this.viewId, url, this.sessionId);
		this.state.url = result.url;
		this.state.title = result.title;
		return navigationReport("Navigated to: ", result, requestedHost);
	}

	/** Open a REAL additional view (viewId `<first>-t<N>`, N monotonic) and make
	 *  it the active tab. Same output shape as CDP newTab. When the backend has
	 *  no live view yet, this just materializes the first tab — there is no
	 *  "current tab" to keep open.
	 *  Drives through navigateInAppView (native page.goto on the NEW tab's view
	 *  when a real Page exists, else the bridge) — the same driver navigate() uses. */
	async newTab(url: string): Promise<string> {
		url = injectTokenIfLocal(url);
		const requestedHost = safeHost(url);
		const minted = this.isActive();
		const prevActive = this.activeTab; // rollback target — openOwned moves the active pointer
		const tab = minted ? this.tabs.openOwned() : this.activeTab;
		tab.lastUrl = ""; // this call supplies the URL — never reload a preserved one
		try {
			await this.ensureView(tab);
		} catch (e) {
			if (minted) this.tabs.rollbackMinted(tab, prevActive); // roll back the tab that never materialized
			throw e;
		}
		let result;
		try {
			result = await navigateInAppView(tab.viewId, url, this.sessionId);
		} catch (e) {
			// The view materialized but the navigation itself failed — unwind
			// the ghost tab (in-app-tabs.rollbackFailedNewTab) and rethrow;
			// callers (incl. multi-URL new_tab's per-URL loop) rely on the
			// throw. navigateInAppView already enriches egress blocks, so we
			// rethrow its (already-enriched) error unchanged. minted === false is
			// the first-tab materialization: today's behavior stands — the first
			// tab is never rolled back.
			if (minted) await rollbackFailedNewTab(this.tabs, tab, prevActive);
			throw e;
		}
		tab.state.url = result.url;
		tab.state.title = result.title;
		surfaceActiveTab(tab.viewId, this.sessionId); // the agent's active tab changed — the visible pane follows it
		return navigationReport(`Opened new tab (${this.tabs.all().length} tabs total)\nURL: `, result, requestedHost);
	}

	async observe(): Promise<BrowserObservation> {
		await this.ensureView();
		await this.refreshState();
		return this.activeTab.registry.observe(this.page);
	}

	async snapshot(): Promise<string> {
		return ObservationRegistry.format(await this.observe());
	}

	async fingerprint(): Promise<string> {
		try {
			await this.ensureView();
			return await fingerprintPage(this.page);
		} catch {
			return "";
		}
	}

	// ── Interaction (A1 drivers live in in-app-actions.ts beside the A2 chain) ──

	async click(selector: string): Promise<string> {
		await this.ensureView();
		await checkTakenAt(() => this.controlAt(selector));
		const viaText = await clickSelectorOrTextFallback(this.viewId, selector, this.actionContext());
		if (viaText) return viaText;
		return reportPress(this.page, "landed", `Clicked: ${selector}`, async () => {
			const snap = await this.snapshot(); // refreshes state.url too
			return `Clicked: ${selector}\nPage: ${this.state.url}\n\n${snap}`;
		});
	}

	controlAt(selector: string): Promise<SelectorAnswer>;
	controlAt(what: ControlSought): Promise<ControlFacts | null>;
	async controlAt(target: string | ControlSought): Promise<SelectorAnswer | ControlFacts> {
		await this.ensureView();
		if (typeof target !== "string") return readInTime(() => "focus" in target ? controlInFocus(this.viewId, target.focus) : controlByTextInApp(this.actionContext(), target.text, target.refs));
		return controlAtSelector((script) => execChecked(this.viewId, script), target);
	}

	async fill(selector: string, value: string): Promise<string> {
		await this.ensureView();
		return fillSelectorInApp(this.viewId, selector, value);
	}

	async select(selector: string, value: string): Promise<string> {
		await this.ensureView();
		return selectOptionInApp(this.viewId, selector, value);
	}

	/** Page access for the secret tools — off the tool-facing contract on purpose:
	 *  a secret never takes the value-echoing BrowserBackend paths (secret-ops.ts). */
	secretOps(): SecretBrowserOps {
		// viewId resolves at CALL time — switch_tab between ops must retarget.
		return createInAppSecretOps({ viewId: () => this.viewId, ensureView: () => this.ensureView(), registry: () => this.activeTab.registry });
	}

	/** The view of the tab the agent is on. */
	activeViewId(): string { return this.viewId; }

	/** The A2 resolution-chain + real-input driver context. Shares this
	 *  backend's registry/page/viewId so refs resolve against the same
	 *  observation state the snapshot minted. */
	private actionContext(): InAppActionContext {
		return { viewId: this.viewId, page: this.page, registry: this.activeTab.registry };
	}

	async clickByRef(ref: number): Promise<InteractionResult> {
		await this.ensureView();
		return clickRefInApp(this.actionContext(), ref);
	}

	async fillByRef(ref: number, value: string): Promise<InteractionResult> {
		await this.ensureView();
		return fillRefInApp(this.actionContext(), ref, value);
	}

	/** Shares the ref-addressed write path: fillRefInApp already routes a ref
	 *  whose element is a <select> through selectFillScript, so `select` with a
	 *  ref means the same thing on both backends. */
	async selectByRef(ref: number, value: string): Promise<InteractionResult> {
		await this.ensureView();
		return fillRefInApp(this.actionContext(), ref, value);
	}

	async clickByText(text: string, refs?: readonly DurableRef[]): Promise<InteractionResult> {
		await this.ensureView();
		return clickWordsInApp(this.actionContext(), text, refs);
	}

	/** Files into the page's chooser over the DevTools protocol (in-app-upload.ts). */
	async uploadByRef(ref: number, files: string[]): Promise<InteractionResult> {
		await this.ensureView();
		return uploadRefInApp(this.actionContext(), ref, files);
	}

	async scroll(opts: ScrollOptions): Promise<string> {
		await this.ensureView();
		return scrollInApp(this.actionContext(), opts);
	}

	async pressKey(press: KeyPress, look?: PressLook): Promise<string> {
		await this.ensureView();
		const said = await pressKeyInApp(this.viewId, press);
		return look ? reportPress(this.page, "landed", said, () => look(said)) : said;
	}

	async relayInput(input: RelayedInput): Promise<void> {
		await this.ensureView();
		await relayInputInApp(this.actionContext(), input);
	}

	// ── Page reads / tabs ──

	async extractText(selector?: string, find?: string): Promise<string> {
		await this.ensureView();
		return extractTextFrom(this.page, selector, find);
	}

	async screenshot(): Promise<ScreenshotResult> {
		await this.ensureView();
		// KB1 credential-focus gate + capture live in in-app-page-io.ts.
		return captureScreenshotInApp(this.viewId, this.page);
	}

	async evaluate(script: string): Promise<string> {
		// Guarded here AND at the tool layer (defense in depth): a blocked
		// script must never reach the bridge from any caller.
		const blockedPattern = scanEvaluateScript(script);
		if (blockedPattern) throw new EvaluateBlockedError(blockedPattern, script);
		await this.ensureView();
		return evaluateScript(this.page, script);
	}

	async inspect(script: string): Promise<string> {
		const blockedPattern = scanEvaluateScript(script);
		if (blockedPattern) throw new EvaluateBlockedError(blockedPattern, script);
		await this.ensureView();
		return inspectScript(script, (expression) => browserInspect(this.viewId, expression, INSPECT_COMPUTE_MS));
	}

	async getInfo(): Promise<string> {
		if (!this.isActive()) return pageInfo(null, IN_APP_ENGINE);
		await this.refreshState();
		return pageInfo(this.page, IN_APP_ENGINE);
	}

	/** This backend's tabs plus the user's own (non-agent-driven) views, which
	 *  are marked as takeover candidates. Indexes are as-of this listing —
	 *  switchTab recomputes the same merge. */
	async listTabs(): Promise<string> {
		return formatTabsListing(this.tabs, (tab) => this.refreshState(tab), this.sessionId);
	}

	/** Switch over the same combined ordering listTabs prints. A user view is
	 *  ADOPTED (owned:false — driven, never closed) and becomes active. */
	async switchTab(index: number): Promise<string> {
		const result = await switchMergedTab(this.tabs, index, this.sessionId);
		if (!result.ok) return result.message;
		await this.refreshState(result.tab);
		const sensitive = sensitivePageStub(this.state.url);
		return sensitive ?? `Switched to tab [${index}]: ${this.state.title} — ${this.state.url}`;
	}

	/** Close ONE owned tab over the same merged ordering `tabs` prints. The
	 *  ownership rules (never a user tab, never the first tab) and active-tab
	 *  adjustment live in in-app-tab-merge.closeMergedTab. */
	async closeTab(index: number): Promise<string> {
		if (!this.isActive()) return listTabsOp([], null); // "No browser session active."
		return closeMergedTab(this.tabs, index, this.sessionId);
	}

	// ── Perception (desktop console/network rings, active tab) ──

	async readConsole(): Promise<string> {
		await this.ensureView();
		return readConsoleInApp(this.viewId);
	}
	async readNetwork(): Promise<string> {
		await this.ensureView();
		return readNetworkInApp(this.viewId);
	}
	async readResponse(url: string): Promise<string> {
		await this.ensureView();
		return readResponseInApp(this.viewId, url);
	}

	// ── Dialogs (beforeunload queue on the desktop — browser-dialogs.ts) ──
	// No ensureView: a dialog can only pend on an EXISTING view — never mint
	// one. promptText is parity only; prompt() isn't interceptable here.

	async dialogAccept(_promptText?: string): Promise<string> {
		if (!this.isActive()) return IN_APP_NO_DIALOG;
		return acceptDialogInApp(this.viewId);
	}

	async dialogDismiss(): Promise<string> {
		if (!this.isActive()) return IN_APP_NO_DIALOG;
		return dismissDialogInApp(this.viewId);
	}

	// ── Downloads — same delegations to downloads.ts the CDP manager makes:
	// one policy, one digest-bound approval/release law for both backends.

	getDownloads(): string {
		return formatRecentDownloads(this.sessionId);
	}

	getDownloadApproval(id: string): DownloadApprovalBinding {
		return getDownloadApprovalBinding(this.sessionId, id);
	}

	async releaseDownload(id: string, approved: DownloadApprovalBinding): Promise<ReleasedDownload> {
		return releasedDownload(await releaseQuarantinedDownload(this.sessionId, id, approved));
	}

	// ── Lifecycle ──

	/** The desktop reported the USER closed one of this backend's views (tab
	 *  strip ✕) — bookkeeping in in-app-tabs.noteTabClosedExternally. */
	noteViewClosedExternally(viewId: string): void {
		noteTabClosedExternally(this.tabs, viewId);
	}

	/** The desktop reported a page in one of this backend's views opened a tab
	 *  (in-app-tabs TabList.adoptSiteOpened). */
	noteTabOpenedBySite(viewId: string, openerViewId: string): void {
		this.tabs.adoptSiteOpened(viewId, openerViewId);
	}

	/** Wedge recovery (instance.ts resetWedgedBrowser). Soft first: a view that
	 *  still answers a ping keeps its tab/URL (only observation state resets;
	 *  returns true). Otherwise drop the views but KEEP the backend — the
	 *  preserved URL reloads on the next ensureView. */
	async recoverFromWedge(): Promise<boolean> {
		if (await probeTabAfterWedge(this.activeTab)) return true;
		dropTabsForWedgeRecovery(this.tabs, this.sessionId);
		return false;
	}

	/** Closes owned views only; adopted user tabs are dropped, never closed. */
	async close(): Promise<void> {
		await closeOwnedTabs(this.tabs, this.sessionId);
	}
}
