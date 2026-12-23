/**
 * One viewer's live look at the browser this server runs for a chat: the
 * picture, its tabs and toolbar state, and the owner's hand on it. The panel's
 * half is public/js/browser-live-bridge.js; live-view-socket.ts carries it.
 *
 * It opens no browser by being looked at: only the owner going to an address
 * or opening a tab does. Everything the owner does goes through the page's own
 * network guard (guards.ts installRequestGuard) like the agent's browsing.
 */
import type { Page } from "playwright";
import { createLogger } from "../../logger.js";
import { handleNextDialog, pendingDialogs, type CapturedDialog } from "../dialog-handler.js";
import { liveBrowserOf } from "../instance.js";
import type { BrowserManager } from "../manager.js";
import { withBrowserLock } from "../mutex.js";
import { rememberSignIns } from "../saved-sign-ins.js";
import { openDropdown, type Dropdown, type OpenDropdown } from "./dropdown.js";
import { applyOwnerInput, parseOwnerInput, type OwnerInput } from "./owner-input.js";
import { PageFeed, type PageNav } from "./page-feed.js";
import { browserHeldByUser, handBackBrowser, holdBrowser } from "./user-hold.js";

const log = createLogger("browser.live-view");

const LOOK_EVERY_MS = 400;
/** A frame the viewer never confirms does not stop the picture for good. */
const FRAME_SEEN_WITHIN_MS = 1_500;
/** How often the owner's own use counts as use for the browser's idle close. */
const KEEP_OPEN_EVERY_MS = 30_000;

export interface LiveTab { viewId: string; url: string; title: string; attached: boolean; agentDriven: true }
export interface LiveViewState {
  type: "state";
  chat: string | null;
  /** "desktop": this chat's browser is in the desktop app's own pane. */
  browser: "open" | "none" | "desktop";
  tabs: LiveTab[];
  nav: (PageNav & { viewId: string; loadError: { url: string; code: number; description: string } | null }) | null;
  held: boolean;
  dialog: CapturedDialog | null;
  dropdown: Dropdown | null;
}
export interface Viewer {
  frame(jpeg: Buffer): void;
  send(message: LiveViewState | { type: "where"; desktop: boolean } | { type: "copied"; text: string } | { type: "failed"; message: string }): void;
}

const pageIds = new WeakMap<Page, number>();
let nextPageId = 1;
/** Prefixed like the desktop's view ids, so the panel knows whose tab it is. */
function viewIdOf(chat: string, page: Page): string {
  if (!pageIds.has(page)) pageIds.set(page, nextPageId++);
  return `view-${chat}-live-${pageIds.get(page)}`;
}

export class LiveView {
  private chat: string | null = null;
  private visible = false;
  private feed: PageFeed | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private looking = false;
  private lastSent = "";
  private seen: (() => void) | null = null;
  private inputs: Promise<void> = Promise.resolve();
  private dropdown: OpenDropdown | null = null;
  /** The press that closed a dropdown does nothing else, so its release does not either. */
  private closingPress = false;
  private loadError: { page: Page; url: string; code: number; description: string } | null = null;
  private keptOpenAt = 0;
  /** This viewer took the browser, so its leaving gives it back. */
  private holding = false;

  constructor(private readonly viewer: Viewer) {}

  async handle(m: Record<string, unknown>): Promise<void> {
    switch (m.t) {
      case "chat": return this.watch(typeof m.chat === "string" && m.chat.length <= 200 ? m.chat : null);
      case "show": return this.show(m.visible === true);
      case "seen": this.seen?.(); return;
      case "handback": return this.handBack();
      case "where": this.viewer.send({ type: "where", desktop: !this.chat || liveBrowserOf(this.chat) === "desktop" }); return;
      default: break;
    }
    if (!this.chat) return;
    const input = parseOwnerInput(m);
    if (input) return this.input(input);
    await this.command(m);
    await this.look();
  }

  async close(): Promise<void> {
    await this.show(false);
    await this.handBack();
  }

  private async watch(chat: string | null): Promise<void> {
    if (chat === this.chat) return;
    await this.handBack();
    await this.drop();
    this.chat = chat;
    this.lastSent = "";
    await this.look();
  }

  private async show(visible: boolean): Promise<void> {
    this.visible = visible;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (!visible) return this.drop();
    this.lastSent = "";
    this.timer = setInterval(() => { void this.look(); }, LOOK_EVERY_MS);
    this.timer.unref?.();
    await this.look();
  }

  private manager(): BrowserManager | null {
    const browser = this.chat ? liveBrowserOf(this.chat) : null;
    return browser === "desktop" ? null : browser;
  }

  /** Follow the tab the session is on, and tell the viewer what changed. */
  private async look(): Promise<void> {
    if (!this.visible || this.looking) return;
    this.looking = true;
    try {
      const page = this.manager()?.activePage() ?? null;
      if (page !== (this.feed?.page ?? null)) {
        await this.drop();
        if (page) this.feed = await PageFeed.open(page, (jpeg) => this.picture(jpeg));
        // Hidden while it opened: nobody would close it.
        if (!this.visible) await this.drop();
      }
      const state = await this.state();
      const text = JSON.stringify(state);
      if (text !== this.lastSent) { this.lastSent = text; this.viewer.send(state); }
    } catch (e) {
      // The page closed or crashed between two looks; the next one starts over.
      log.debug(`look failed: ${(e as Error).message.split("\n")[0]}`);
      await this.drop();
    } finally {
      this.looking = false;
    }
  }

  private async state(): Promise<LiveViewState> {
    const chat = this.chat;
    const manager = this.manager();
    const base = { type: "state" as const, chat, held: chat !== null && browserHeldByUser(chat) };
    if (!chat || !manager) {
      const desktop = chat !== null && liveBrowserOf(chat) === "desktop";
      return { ...base, browser: desktop ? "desktop" : "none", tabs: [], nav: null, dialog: null, dropdown: null };
    }
    const active = manager.activePage();
    const nav = this.feed ? await this.feed.nav() : null;
    const error = this.loadError?.page === active ? this.loadError : null;
    const tabs = manager.listOwnedPages().map((page) => ({
      viewId: viewIdOf(chat, page), url: page.url(), title: page === active ? nav?.title ?? "" : "",
      attached: page === active, agentDriven: true as const,
    }));
    return {
      ...base, browser: "open", tabs,
      nav: nav && active ? { ...nav, viewId: viewIdOf(chat, active), loadError: error && { url: error.url, code: error.code, description: error.description } } : null,
      dialog: active ? pendingDialogs(active)[0] ?? null : null,
      dropdown: this.dropdown?.view ?? null,
    };
  }

  private async picture(jpeg: Buffer): Promise<void> {
    const drawn = new Promise<void>((resolve) => {
      const late = setTimeout(resolve, FRAME_SEEN_WITHIN_MS);
      this.seen = () => { clearTimeout(late); resolve(); };
    });
    this.viewer.frame(jpeg);
    await drawn;
  }

  private async drop(): Promise<void> {
    const feed = this.feed;
    this.feed = null;
    this.dropdown = null;
    this.seen?.();
    await feed?.close();
  }

  private take(): void {
    const chat = this.chat!;
    this.holding = true;
    holdBrowser(chat, async () => {
      const context = this.managerOf(chat)?.activePage()?.context();
      if (context) await rememberSignIns(context).catch((e: Error) => log.warn(`sign-ins were not saved: ${e.message.split("\n")[0]}`));
    });
  }

  private managerOf(chat: string): BrowserManager | null {
    const browser = liveBrowserOf(chat);
    return browser === "desktop" ? null : browser;
  }

  private async handBack(): Promise<void> {
    if (!this.holding || !this.chat) return;
    this.holding = false;
    await this.inputs;
    await handBackBrowser(this.chat);
    await this.look();
  }

  /** In the order the owner did it; one that fails does not stop the next. */
  private input(input: OwnerInput): Promise<void> {
    const feed = this.feed;
    // Moving the pointer over the picture is looking, not taking over.
    const hover = input.t === "mouse" && input.kind === "move";
    if (!feed || (hover && !browserHeldByUser(this.chat!))) return Promise.resolve();
    this.take();
    this.inputs = this.inputs.then(async () => {
      // A page stopped on a dialog takes no input until the dialog is answered.
      if (pendingDialogs(feed.page).length > 0) return;
      await this.keepOpen();
      if (!hover && await this.closedDropdown(input)) return this.look();
      await applyOwnerInput(feed.page, feed.size, input);
      if (input.t === "mouse" && input.kind === "up" && pendingDialogs(feed.page).length === 0) {
        this.dropdown = await openDropdown(feed.page, { x: input.x * feed.size.width, y: input.y * feed.size.height });
      }
      if (!hover) await this.look();
    }).catch((e: Error) => { log.debug(`${input.t} input failed: ${e.name}`); });
    return this.inputs;
  }

  /** An open dropdown closes on whatever is done outside it. True when closing
   *  it was all this input was for. */
  private async closedDropdown(input: OwnerInput): Promise<boolean> {
    if (input.t === "mouse" && input.kind === "up" && this.closingPress) { this.closingPress = false; return true; }
    const open = this.dropdown;
    if (!open) return false;
    this.dropdown = null;
    await open.dismiss();
    this.closingPress = input.t === "mouse";
    return this.closingPress || (input.t === "key" && input.key === "Escape");
  }

  private async keepOpen(): Promise<void> {
    if (Date.now() - this.keptOpenAt < KEEP_OPEN_EVERY_MS) return;
    this.keptOpenAt = Date.now();
    await this.manager()?.getPage();
  }

  private async command(m: Record<string, unknown>): Promise<void> {
    const feed = this.feed;
    switch (m.t) {
      case "go": this.take(); return this.go(String(m.url ?? ""), false);
      case "newtab": this.take(); return this.go(typeof m.url === "string" ? m.url : "", true);
      case "back": this.take(); return feed?.step(-1);
      case "forward": this.take(); return feed?.step(1);
      case "reload": this.take(); this.loadError = null; return feed?.reload();
      case "stop": this.take(); return feed?.stopLoading();
      case "tab": case "close": return this.tab(m.t, String(m.viewId ?? ""));
      case "option": {
        const open = this.dropdown;
        this.dropdown = null;
        if (open) { this.take(); await (typeof m.index === "number" ? open.choose(m.index) : open.dismiss()); }
        return;
      }
      case "dialog":
        if (feed) { this.take(); await handleNextDialog(feed.page, m.accept === true ? "accept" : "dismiss", typeof m.text === "string" ? m.text : undefined); }
        return;
      case "copy": {
        if (!feed || pendingDialogs(feed.page).length > 0) return;
        const text = await feed.page.evaluate("String(getSelection() ?? '')").catch(() => "") as string;
        if (text) this.viewer.send({ type: "copied", text });
        return;
      }
      default: return;
    }
  }

  private async tab(what: "tab" | "close", viewId: string): Promise<void> {
    const chat = this.chat!;
    const manager = this.manager();
    const index = manager?.listOwnedPages().findIndex((page) => viewIdOf(chat, page) === viewId) ?? -1;
    if (!manager || index < 0) return;
    this.take();
    const message = await withBrowserLock(chat, () => (what === "tab" ? manager.switchTab(index) : manager.closeTab(index)));
    if (what === "close" && manager.listOwnedPages().length === 1 && message.includes("only tab")) {
      this.viewer.send({ type: "failed", message: "This is the only tab. Go to another address instead." });
    }
  }

  /** Open an address, in the tab shown or a new one, starting the browser if
   *  the chat has none. The load itself is not waited for: the picture shows it. */
  private async go(raw: string, inNewTab: boolean): Promise<void> {
    const chat = this.chat!;
    if (raw && !/^https?:\/\//i.test(raw)) {
      this.viewer.send({ type: "failed", message: "Only web addresses (http or https) open here." });
      return;
    }
    const browser = liveBrowserOf(chat, true);
    if (!browser || browser === "desktop") return;
    try {
      const page = await withBrowserLock(chat, async () => {
        if (inNewTab && browser.activePage()) await browser.newTab("about:blank");
        return browser.getPage();
      });
      if (raw) void this.load(page, raw);
    } catch (e) {
      log.warn(`the browser could not be opened: ${(e as Error).message.split("\n")[0]}`);
      this.viewer.send({ type: "failed", message: "The browser could not be started on this server." });
    }
  }

  private async load(page: Page, url: string): Promise<void> {
    this.loadError = null;
    try {
      await page.goto(url, { waitUntil: "commit", timeout: 30_000 });
    } catch (e) {
      const reason = /net::(ERR_[A-Z_]+)/.exec((e as Error).message)?.[1] ?? "The page did not answer in time";
      // Stopped by the owner, replaced by another address, or a download.
      if (page.isClosed() || reason === "ERR_ABORTED" || /interrupted by another navigation|Download is starting/.test((e as Error).message)) return;
      this.loadError = { page, url, code: reason === "ERR_BLOCKED_BY_CLIENT" ? -20 : -2, description: reason };
      await this.look();
    }
  }
}
