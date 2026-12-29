/**
 * One way to ask either browser about a page over the DevTools protocol, for
 * what a script in the page can't see: frames of other sites, closed shadow
 * roots, the address the browser itself has for the page.
 *
 * External Chrome is asked over Playwright's sessions, the in-app view over the
 * desktop bridge (desktop/src/browser-protocol-read.ts). A frame of another
 * site runs in a process of its own and answers for itself, so a call names it.
 */
import type { CDPSession, Frame, Page } from "playwright";
import type { BrowserReadMethod } from "../desktop-contract/browser-bridge.js";
import { browserProtocol } from "./bridge-client.js";

export interface PageProtocol {
  /** `frameId`: a frame in a process of its own; absent for the page and the
   *  frames that share its process. */
  send<T>(method: BrowserReadMethod, params: Record<string, unknown>, frameId?: string): Promise<T>;
}

export const viewProtocol = (viewId: string): PageProtocol => ({
  send: <T>(method: BrowserReadMethod, params: Record<string, unknown>, frameId?: string) => browserProtocol(viewId, method, params, frameId) as Promise<T>,
});

type Send = (method: string, params: Record<string, unknown>) => Promise<unknown>;

class ChromePage implements PageProtocol {
  /** Frame id → its own session. */
  private readonly own = new Map<string, { session: CDPSession; frame: Frame }>();
  private readonly found = new WeakSet<Frame>();
  private looking: Promise<void> | null = null;

  constructor(private readonly page: Page, private readonly main: CDPSession) {}

  async send<T>(method: BrowserReadMethod, params: Record<string, unknown>, frameId?: string): Promise<T> {
    const session = frameId ? await this.sessionOf(frameId) : this.main;
    try {
      return await (session.send as Send).call(session, method, params) as T;
    } catch (e) {
      if (frameId && /closed|detached/i.test((e as Error).message)) this.forget(frameId);
      throw e;
    }
  }

  private async sessionOf(frameId: string): Promise<CDPSession> {
    // A look already under way may have begun before the frame was there.
    for (let i = 0; i < 2 && !this.own.has(frameId); i++) await (this.looking ??= this.look().finally(() => { this.looking = null; }));
    const own = this.own.get(frameId);
    if (!own) throw new Error("the frame has no session of its own");
    return own.session;
  }

  private forget(frameId: string): void {
    const own = this.own.get(frameId);
    if (own) this.found.delete(own.frame);
    this.own.delete(frameId);
  }

  private async look(): Promise<void> {
    await Promise.all(this.page.frames().map(async (frame) => {
      if (!frame.parentFrame() || this.found.has(frame)) return;
      // Refused for a frame that shares its page's process.
      const session = await this.page.context().newCDPSession(frame).catch(() => null);
      if (!session) return;
      const { targetInfo } = await session.send("Target.getTargetInfo");
      this.found.add(frame);
      this.own.set(targetInfo.targetId, { session, frame });
    }));
  }
}

const pages = new WeakMap<Page, Promise<PageProtocol | null>>();

/** External Chrome's page; null for Firefox and WebKit, which have no such protocol. */
export function pageProtocol(page: Page): Promise<PageProtocol | null> {
  const open = pages.get(page);
  if (open) return open;
  const opening = page.context().newCDPSession(page).then((session) => new ChromePage(page, session), (e: Error) => {
    if (/only .*Chromium/i.test(e.message)) return null;
    throw e;
  });
  pages.set(page, opening);
  opening.catch(() => pages.delete(page));
  return opening;
}

/** Ask this page anew next time: its session no longer answers. */
export const forgetPage = (page: Page): void => { pages.delete(page); };
