import { attemptPress, reportPress } from "./single-press.js";
import { checkTakenAt, controlAtLocator, type SelectorAnswer } from "./selector-control.js";
import { controlByText } from "./actions.js";
import { readInTime, type ControlFacts } from "./control-facts.js";
import type { Page, BrowserContext, Response } from "playwright";
import { ObservationRegistry, type BrowserObservation, type DurableRef } from "./observation.js";
import { fingerprintPage, scrollPage, clickRefOn, fillRefOn, selectRefOn, clickTextOn, uploadRefOn } from "./interactions.js";
import { relayInputCdp, type RelayedInput } from "./relayed-input.js";
import { pressKeyCdp, type KeyPress, type PressLook } from "./key-press.js";
import { installDialogHandler, handleNextDialog } from "./dialog-handler.js";
import { pendingDialogs, unlessDialog } from "./dialog-queue.js";
import { installRequestGuard } from "./guards.js";
import { wirePopupAdoption } from "./manager-popups.js";
import { closeCdpTab, openCdpTab, type CdpTabHost } from "./manager-tabs.js";
import { ACTION_TIMEOUT, sharedBrowserUserDataDir, type BrowserEngine } from "./launcher.js";
import { acquireSessionContext, forceKillSharedBrowser, releaseSessionContext } from "./runtime.js";
import {
  formatRecentDownloads,
  getDownloadApprovalBinding,
  installDownloadHandler,
  releasedDownload,
  releaseQuarantinedDownload,
  type DownloadApprovalBinding,
  type ReleasedDownload,
} from "./downloads.js";
import { injectTokenIfLocal } from "./auth-context.js";
import { safeHost, redirectMessage } from "./redirect.js";
import { safeBrowserPageLabel, sensitivePageStub } from "./guards.js";
import { getRuntimeConfig } from "../config.js";
import {
  extractTextFrom, screenshotAsBase64, evaluateScript, gotoPage,
  listTabs as listTabsOp, resolveSwitchTab, pageInfo,
  type ScreenshotResult,
} from "./page-ops.js";
import { inspectOnPage } from "./inspect-script.js";
import { isBlankish } from "./blankish.js";
import { consoleCaptureRefusal, networkCaptureRefusal, responseCaptureRefusal } from "./cdp-capture-refusals.js";
import type { BrowserMode } from "../types.js";
import { waitForContinuityCacheRestore } from "./continuity-cache.js";
import type { BrowserBackend, ControlSought, InteractionResult, ScrollOptions } from "./backend.js";
import { PasswordFieldRefused, isPasswordFieldType } from "./password-field-rule.js";
import { pressSelector } from "./guarded-click.js";
import { controlInFocus, noteFill } from "./press-guard.js";
import { runApart } from "./isolated-read.js";
import { selfPort } from "../security/layer/loopback-grant.js";

export interface BrowserContextRuntime {
  acquire(
    engine: BrowserEngine,
    mode: BrowserMode,
    ownerId: string,
    userDataDir?: string,
  ): Promise<BrowserContext>;
  release(context: BrowserContext, mode: BrowserMode): Promise<void>;
  reset(): void | Promise<void>;
}

const sharedBrowserRuntime: BrowserContextRuntime = {
  acquire: acquireSessionContext,
  release: releaseSessionContext,
  reset: forceKillSharedBrowser,
};

/**
 * Per-session browser surface. Each session owns its own tabs + observation
 * registry inside the shared Chrome (see runtime.ts), so a mission navigating
 * mid-task can't move the tab or reassign the refs another session is using.
 * The Chrome process and connection are NOT owned here — close() only tears
 * down this session's tabs (and its own context in isolated mode).
 */
export class BrowserManager implements BrowserBackend {
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private owned: Page[] = [];
  private currentEngine: BrowserEngine = "chromium";
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private registry = new ObservationRegistry();
  private onIdle: (() => void) | null = null;
  private peerPages: (() => Page[]) | null = null;
  private popupWiredContexts = new WeakSet<BrowserContext>();

  constructor(
    private readonly sessionId: string = "default",
    private readonly mode: BrowserMode = "isolated",
    private readonly runtime: BrowserContextRuntime = sharedBrowserRuntime,
  ) {}

  /** Called when the idle timer fires after this session is torn down. */
  setIdleHandler(fn: () => void): void { this.onIdle = fn; }
  /** Supplies tabs owned by other sessions so we never adopt one of theirs. */
  setPeerPages(fn: () => Page[]): void { this.peerPages = fn; }
  listOwnedPages(): Page[] { return this.owned.filter((p) => !p.isClosed()); }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const ms = getRuntimeConfig().browserIdleTimeoutMs;
    this.idleTimer = setTimeout(() => {
      void this.close().then(() => { try { this.onIdle?.(); } catch { /* ignore */ } });
    }, ms);
    this.idleTimer.unref?.();
  }

  private adoptPage(p: Page): Page {
    p.setDefaultTimeout(ACTION_TIMEOUT);
    installDialogHandler(p);
    installDownloadHandler(p, this.sessionId);
    return p;
  }

  /** The tab this session is on, without opening one. */
  activePage(): Page | null { return this.page && !this.page.isClosed() ? this.page : null; }
  getEngine(): BrowserEngine { return this.currentEngine; }
  getCurrentUrl(): string { try { return this.page?.url() || ""; } catch { return ""; } }
  isOnOwnApp(): boolean {
    const port = selfPort();
    return new RegExp(`^https?://(127\\.0\\.0\\.1|localhost):${port}`, "i").test(this.getCurrentUrl());
  }

  /** Adopt an unclaimed blank tab (consuming Chrome's initial about:blank so
   *  stray tabs don't pile up) or open a fresh one for this session. */
  private async acquirePage(): Promise<Page> {
    const ctx = this.context!;
    const peers = this.peerPages ? this.peerPages() : [];
    const adoptable = ctx.pages().find(
      (p) => !p.isClosed() && !peers.includes(p) && !this.owned.includes(p) && isBlankish(p.url()),
    );
    const page = adoptable ?? (await ctx.newPage());
    if (!this.owned.includes(page)) this.owned.push(page);
    return this.adoptPage(page);
  }

  /** The page a press goes to. Behind an open dialog the page answers nothing,
   *  `getPage`'s look at it included, and the press then says so (single-press.ts). */
  private async pressPage(): Promise<Page> {
    const page = this.activePage();
    return page && pendingDialogs(page).length > 0 ? page : this.getPage();
  }

  async getPage(engine?: BrowserEngine): Promise<Page> {
    if (engine && engine !== this.currentEngine && this.context) {
      await this.close();
    }
    if (engine) this.currentEngine = engine;

    if (this.page && !this.page.isClosed()) {
      if (sensitivePageStub(this.page.url())) {
        this.armIdle();
        return this.page;
      }
      try {
        const open = this.page;
        await unlessDialog(open, () => open.title(), "");
        this.armIdle();
        return this.page;
      } catch {
        this.page = null;
        this.context = null;
      }
    }

    // Bind the shared Chrome to THIS session's profile dir. On the CDP backend
    // the profile's userDataDir is what holds its logins/cookies, so the CDP
    // twin of a profile stays logged in across restarts and mirrors the in-app
    // partition. The default profile aliases the legacy shared dir, so default
    // sessions are byte-for-byte unchanged. (Shared-Chrome caveat: one Chrome
    // process = one userDataDir, so the FIRST session to launch the shared
    // browser fixes it for concurrent CDP sessions — see runtime.getSharedBrowser.)
    this.context = await this.runtime.acquire(
      this.currentEngine,
      this.mode,
      this.sessionId,
      sharedBrowserUserDataDir(),
    );
    // Install the context-level SSRF/scheme request guard so EVERY navigation
    // this context makes (click/act/fill-induced, redirect hop, JS-redirect) is
    // egress-checked at the request layer — not just the initial navigate URL.
    // Idempotent: guards each context at most once (shared mode reuses one).
    await installRequestGuard(this.context);
    // Adopt site-opened popups (window.open / target=_blank) into `owned`.
    // Accessors, not `this.owned` by ref — newTab reassigns it on cleanup.
    wirePopupAdoption(this.context, {
      wired: this.popupWiredContexts,
      isOwned: (p) => this.owned.includes(p),
      addOwned: (p) => { this.owned.push(p); },
      peers: () => (this.peerPages ? this.peerPages() : []),
      adopt: (p) => this.adoptPage(p),
    });
    this.page = await this.acquirePage();
    this.armIdle();
    return this.page;
  }

  /** The accessor host manager-tabs.ts drives new_tab/close_tab through —
   *  `owned`/`page` stay owned HERE (see CdpTabHost's raw-vs-live contract). */
  private tabHost(): CdpTabHost {
    return {
      mode: () => this.mode,
      ensureContext: async () => { await this.getPage(); },
      newPage: () => this.context!.newPage(),
      adoptPage: (p) => this.adoptPage(p),
      listOwnedPages: () => this.listOwnedPages(),
      isOwned: (p) => this.owned.includes(p),
      addOwned: (p) => { this.owned.push(p); },
      removeOwned: (p) => { this.owned = this.owned.filter((x) => x !== p); },
      getActive: () => this.page,
      setActive: (p) => { this.page = p; },
    };
  }

  async newTab(url: string): Promise<string> {
    return openCdpTab(this.tabHost(), url);
  }

  async closeTab(index: number): Promise<string> {
    return closeCdpTab(this.tabHost(), index);
  }

  async navigate(url: string, engine?: BrowserEngine): Promise<string> {
    url = injectTokenIfLocal(url);
    const requestedHost = safeHost(url);
    const page = await this.getPage(engine);
    // gotoPage owns the shared native goto + status read (page-ops.ts); this
    // backend keeps its OWN settle/title/redirect handling below unchanged —
    // the title is read AFTER the load-settle waits so a client-rendered title
    // is never stale.
    const nav = await gotoPage(page, url);
    if (this.mode === "continuity") await waitForContinuityCacheRestore(page);
    const status = nav.status ?? "unknown";
    // HTTP error responses (404, 500, etc.) are NOT a successful navigation
    // outcome — silently returning "Status: 404" as ok let agents treat broken
    // pages as live. Surface via thrown Error so the outer handler converts to err().
    if (typeof status === "number" && status >= 400) {
      throw new Error(`Navigation failed: HTTP ${status} (${safeBrowserPageLabel(page.url())})`);
    }
    const sensitive = sensitivePageStub(page.url());
    try { await page.waitForLoadState("load", { timeout: 5000 }); } catch { /* load timeout ok */ }
    await page.waitForTimeout(1000);

    if (sensitive) return sensitive;
    const title = await page.title();
    const redirect = redirectMessage(requestedHost, safeHost(page.url()));
    // Deliberately NO snapshot here: handleNavigate appends the canonical
    // post-action snapshot (external-content wrap).
    // Snapshotting here too ran a second full DOM extract + iframe traversal
    // on every navigate whose output was just "page unchanged" noise.
    return `Navigated to: ${page.url()}\nStatus: ${status}\nTitle: ${title}${redirect}`;
  }

  async click(selector: string): Promise<string> {
    const page = await this.pressPage();
    const reach = await attemptPress(page, async () => {
      await page.waitForSelector(selector, { state: "visible", timeout: 5000 });
      await checkTakenAt(() => this.controlAt(selector));
      return pressSelector(page, selector, ACTION_TIMEOUT);
    });
    return reportPress(page, reach, `Clicked: ${selector}`, async () => {
      await page.waitForTimeout(1000);
      const snap = await this.snapshot();
      return `Clicked: ${selector}\nPage: ${page.url()}\n\n${snap}`;
    });
  }

  controlAt(selector: string): Promise<SelectorAnswer>;
  controlAt(what: ControlSought): Promise<ControlFacts | null>;
  async controlAt(target: string | ControlSought): Promise<SelectorAnswer | ControlFacts> {
    if (typeof target !== "string") return readInTime(async () => "focus" in target ? controlInFocus(await this.getPage(), target.focus) : controlByText(await this.getPage(), target.text, target.refs));
    return controlAtLocator(await this.getPage(), target);
  }

  async fill(selector: string, value: string): Promise<string> {
    const page = await this.getPage();
    await page.waitForSelector(selector, { state: "visible", timeout: 5000 });
    if (isPasswordFieldType(await page.locator(selector).first().getAttribute("type"))) throw new PasswordFieldRefused();
    await noteFill(page);
    await page.fill(selector, value, { timeout: ACTION_TIMEOUT });
    // Best-effort readback: confirm the value actually landed. If the readback
    // itself throws (element gone, navigation, detach) we don't bury the
    // underlying successful fill.
    try {
      const actual = await page.locator(selector).inputValue();
      if (actual === value) {
        return `Filled "${selector}" with value (${value.length} chars)`;
      }
      throw new Error(`Fill did not land: expected '${value}' got '${actual}'`);
    } catch (e) {
      // Re-throw the mismatch error — only swallow readback-machinery failures.
      if ((e as Error).message?.startsWith("Fill did not land:")) throw e;
      return `Filled "${selector}" (verification skipped: readback failed)`;
    }
  }

  async select(selector: string, value: string): Promise<string> {
    const page = await this.getPage();
    await noteFill(page);
    const selected = await page.selectOption(selector, value, { timeout: ACTION_TIMEOUT });
    return `Selected "${selected.join(", ")}" in ${selector}`;
  }

  async observe(): Promise<BrowserObservation> {
    const page = await this.getPage();
    return this.registry.observe(page);
  }

  // Obstructions and native dialogs are surfaced at the TOP. First call after
  // navigation emits the full ref list; subsequent calls emit a diff
  // (+ added / - removed / ~ changed).
  async snapshot(): Promise<string> {
    const page = await this.getPage();
    const obs = await this.registry.observe(page);
    return ObservationRegistry.format(obs);
  }

  /** What a snapshot ref names on this page (secret fills resolve refs here). */
  observationRegistry(): ObservationRegistry { return this.registry; }

  exportRegistry(): unknown { return this.registry.serialize(); }
  importRegistry(state: unknown): void { this.registry.restore(state); }

  // Bodies live in interactions.ts (see its header comment for semantics).
  async fingerprint(): Promise<string> {
    try {
      return await fingerprintPage(await this.getPage());
    } catch {
      return "";
    }
  }

  async scroll(opts: ScrollOptions): Promise<string> {
    return scrollPage(await this.getPage(), this.registry, opts);
  }

  async pressKey(press: KeyPress, look?: PressLook): Promise<string> {
    return pressKeyCdp(await this.pressPage(), press, { look });
  }

  async relayInput(input: RelayedInput): Promise<void> {
    await relayInputCdp(await this.getPage(), input);
  }

  async clickByRef(ref: number): Promise<InteractionResult> {
    return clickRefOn(await this.pressPage(), this.registry, ref);
  }

  async fillByRef(ref: number, value: string): Promise<InteractionResult> {
    return fillRefOn(await this.getPage(), this.registry, ref, value);
  }

  async selectByRef(ref: number, value: string): Promise<InteractionResult> {
    return selectRefOn(await this.getPage(), this.registry, ref, value);
  }

  async clickByText(text: string, refs?: readonly DurableRef[]): Promise<InteractionResult> {
    return clickTextOn(await this.pressPage(), this.registry, text, refs);
  }

  async uploadByRef(ref: number, files: string[]): Promise<InteractionResult> {
    return uploadRefOn(await this.pressPage(), this.registry, ref, files);
  }

  // Console/network capture rides the desktop's WebContentsView plumbing — so
  // these refuse here. WHICH refusal depends on why this manager is the
  // session's backend (external Chrome vs the emulated stand-in): see
  // cdp-capture-refusals.ts.
  async readConsole(): Promise<string> {
    return consoleCaptureRefusal(this.sessionId);
  }
  async readNetwork(): Promise<string> {
    return networkCaptureRefusal(this.sessionId);
  }
  async readResponse(_url: string): Promise<string> {
    return responseCaptureRefusal(this.sessionId);
  }

  async dialogAccept(promptText?: string): Promise<string> {
    const page = await this.getPage();
    return handleNextDialog(page, "accept", promptText);
  }
  async dialogDismiss(): Promise<string> {
    const page = await this.getPage();
    return handleNextDialog(page, "dismiss");
  }
  async extractText(selector?: string, find?: string): Promise<string> {
    return extractTextFrom(await this.getPage(), selector, find);
  }
  async screenshot(): Promise<ScreenshotResult> {
    return screenshotAsBase64(await this.getPage(), this.currentEngine);
  }
  async evaluate(script: string, apart = false): Promise<string> {
    return apart ? String(await runApart(await this.getPage(), script)) : evaluateScript(await this.getPage(), script);
  }
  async inspect(script: string): Promise<string> {
    return inspectOnPage(await this.getPage(), this.currentEngine, script);
  }
  async listTabs(): Promise<string> {
    return listTabsOp(this.listOwnedPages(), this.page);
  }
  async switchTab(index: number): Promise<string> {
    const result = await resolveSwitchTab(this.listOwnedPages(), index);
    if (result.ok && result.page) {
      this.page = this.adoptPage(result.page);
    }
    return result.message;
  }
  async getInfo(): Promise<string> {
    return pageInfo(this.page, this.currentEngine);
  }
  getDownloads(): string { return formatRecentDownloads(this.sessionId); }
  getDownloadApproval(id: string): DownloadApprovalBinding {
    return getDownloadApprovalBinding(this.sessionId, id);
  }
  async releaseDownload(id: string, approved: DownloadApprovalBinding): Promise<ReleasedDownload> {
    return releasedDownload(await releaseQuarantinedDownload(this.sessionId, id, approved));
  }

  /** Tear down only this session's tabs + refs. The shared Chrome stays up;
   *  in isolated mode the session's own context is closed too. */
  async close(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    // Cache Storage can only be read through a live page. Continuity must
    // serialize and close the context before its owned tabs are torn down.
    if (this.context && this.mode === "continuity") {
      await this.runtime.release(this.context, this.mode);
      this.context = null;
      this.page = null;
      this.owned = [];
      this.registry.reset();
      return;
    }
    this.registry.reset();
    for (const p of this.owned) {
      try { if (!p.isClosed()) await p.close(); } catch { /* already closed */ }
    }
    this.owned = [];
    if (this.context) await this.runtime.release(this.context, this.mode);
    this.context = null;
    this.page = null;
  }

  isActive(): boolean {
    return this.page !== null && !this.page.isClosed();
  }

  async resetRuntime(): Promise<void> { await this.runtime.reset(); }
}
