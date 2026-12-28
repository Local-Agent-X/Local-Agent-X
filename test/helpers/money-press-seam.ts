/**
 * The seams of the browser money-press tests: the approval card, the backend
 * the tool gets, and the desktop bridge played by a page of the same Chromium.
 * Imports nothing of the source, since the mocks that use it stand in for it.
 */
import type { CDPSession, Page } from "playwright";

export const seam = {
  manager: null as unknown,
  page: null as unknown,
  asked: [] as Array<Record<string, unknown>>,
  /** False: the page can't be read at all, in either browser. */
  readable: true,
  /** True: the in-app view is an app from before the protocol read: the real
   *  client is asked, with a desktop that never answers what it doesn't know. */
  oldApp: false,
  /** True: wait for a page to settle, as the browser does. The pages here
   *  stand still, and the wait is most of the time a press takes. */
  settles: false,
  answer: (async () => true) as () => Promise<boolean>,
};

type Original = () => Promise<unknown>;

export const approvals = () => ({
  getApprovalManager: () => ({
    requestApprovalDetailed: async (card: Record<string, unknown>) => { seam.asked.push(card); return { approved: await seam.answer() }; },
  }),
});

export const backends = async (original: Original) => ({
  ...await original() as object,
  getBrowserManager: () => seam.manager,
  withBrowserLock: (_session: string, run: () => Promise<unknown>) => run(),
});

export const isolatedRead = async (original: Original) => {
  type Read = (...args: unknown[]) => Promise<unknown>;
  const real = await original() as { readPage: Read; readView: Read };
  // Only the look before a press goes unanswered; the element is still found,
  // and the browser still knows where the page is.
  const look = (read: Read): Read => (...args) => (seam.readable ? read(...args) : Promise.reject(new Error("no answer")));
  return { ...real, readPage: look(real.readPage), readView: look(real.readView) };
};

export const stability = async (original: Original) => {
  const real = await original() as { waitForStability: (...args: unknown[]) => Promise<void> };
  return { ...real, waitForStability: async (...args: unknown[]) => { if (seam.settles) await real.waitForStability(...args); } };
};

export const bridge = async (original: Original) => {
  const page = () => seam.page as Page;
  // The desktop runs these beside the page's own scripts, in an isolated world
  // (desktop/src/server-bridge-browser.ts), and so does this.
  const mains = new WeakMap<Page, Promise<CDPSession>>();
  const main = (): Promise<CDPSession> => {
    if (!mains.has(page())) mains.set(page(), page().context().newCDPSession(page()));
    return mains.get(page())!;
  };
  const beside = async (script: string) => {
    const cdp = await main();
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const { executionContextId } = await cdp.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "desktop" });
    const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", { contextId: executionContextId, expression: script, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.text);
    return result.value as unknown;
  };
  // The desktop asks a frame of another site in that frame's own session
  // (desktop/src/browser-protocol-read.ts); Playwright opens one by the frame.
  const own = new Map<string, CDPSession>();
  const sessionOf = async (frameId?: string): Promise<CDPSession> => {
    if (!frameId) return main();
    for (const frame of own.has(frameId) ? [] : page().frames().slice(1)) {
      const session = await page().context().newCDPSession(frame).catch(() => null);
      if (session) own.set((await session.send("Target.getTargetInfo")).targetInfo.targetId, session);
    }
    if (!own.has(frameId)) throw new Error("No target with given id found");
    return own.get(frameId)!;
  };
  const real = await original() as { browserProtocol: (...args: unknown[]) => Promise<unknown> };
  return {
    ...real,
    browserLifecycle: async () => ({ ping: { ok: true, url: page().url(), title: await page().title(), userActive: false } }),
    browserExec: async (_view: string, script: string) => beside(script),
    browserProtocol: async (_view: string, method: string, params: Record<string, unknown>, frameId?: string) => {
      if (seam.oldApp) return real.browserProtocol(_view, method, params, frameId);
      const session = await sessionOf(frameId);
      return (session.send as (m: string, p: unknown) => Promise<unknown>).call(session, method, params).catch((e: Error) => {
        if (frameId) own.delete(frameId);
        throw e;
      });
    },
    browserInput: async (_view: string, e: { type: string; x?: number; y?: number; keyCode?: string; modifiers?: string[] }) => {
      const { mouse, keyboard } = page();
      if (e.type === "mouseMove") await mouse.move(e.x!, e.y!);
      else if (e.type === "mouseDown") await mouse.down();
      else if (e.type === "mouseUp") await mouse.up();
      // Playwright's key press makes the character itself; Electron's needs the char event.
      else if (e.type === "keyDown") await keyboard.down(e.modifiers?.includes("control") && e.keyCode === "a" ? "Control+a" : e.keyCode!).catch(() => undefined);
      else if (e.type === "keyUp") await keyboard.up(e.keyCode!).catch(() => undefined);
      else if (e.keyCode && e.keyCode.length === 1 && e.keyCode !== "\r" && e.keyCode !== " ") await keyboard.insertText(e.keyCode);
      return {};
    },
  };
};
