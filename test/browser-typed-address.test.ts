// @vitest-environment happy-dom
// Which page loads count as an address the user typed. Only those get the
// error card's "Proceed" past an untrusted certificate (browser-cert-proceed.ts).
//
// Runs the real chain: the page scripts (browser-tab, browser-error-card,
// browser-library) on the real preload bridge, into the real IPC handlers. Only
// Electron and the view pool are fakes; the fake page load fails the way
// Chromium fails one with a self-signed certificate.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

type Fn = (...args: unknown[]) => unknown;

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  rendererListeners: new Map<string, (...args: unknown[]) => unknown>(),
  certListener: null as null | ((...args: unknown[]) => unknown),
  mainWin: null as unknown as { isDestroyed(): boolean; webContents: { send: Fn; getZoomFactor(): number } },
  view: null as unknown,
}));

vi.mock("electron", () => ({
  app: { on: (name: string, fn: Fn) => { if (name === "certificate-error") h.certListener = fn; } },
  ipcMain: { handle: (channel: string, fn: Fn) => { h.handlers.set(channel, fn); } },
  ipcRenderer: {
    invoke: async (channel: string, ...args: unknown[]) => h.handlers.get(channel)?.({ sender: h.mainWin.webContents }, ...args),
    on: (channel: string, fn: Fn) => { h.rendererListeners.set(channel, fn); },
    send: () => {},
  },
  contextBridge: { exposeInMainWorld: (name: string, api: unknown) => { (window as unknown as Record<string, unknown>)[name] = api; } },
  webUtils: {},
}));
vi.mock("../desktop/src/window", () => ({ getMainWindow: () => h.mainWin }));
vi.mock("../desktop/src/browser-views", () => ({
  createBrowserView: () => {},
  closeBrowserView: () => {},
  getBrowserView: () => h.view,
  viewIdForWebContents: () => "foreground",
  getAttachedViewId: () => "foreground",
  listBrowserViews: () => [],
  setPoolChangedListener: () => {},
  setAgentViewEvictedNotifier: () => {},
  setPaneTabOpener: () => {},
  setAgentTabOpenedNotifier: () => {},
  setViewEndedNotifier: () => {},
  hideAttachedBrowserView: () => {},
  setBrowserChatOverlay: () => {},
  setBrowserViewBounds: () => {},
  showBrowserView: () => {},
  showBrowserViewIfPaneShowing: () => true,
}));
vi.mock("../desktop/src/browser-partition", () => ({ SHARED_BROWSER_PARTITION: "persist:test" }));
vi.mock("../desktop/src/browser-perception", () => ({ emitAgentTabOpened: () => {}, emitAgentViewClosed: () => {} }));
vi.mock("../desktop/src/browser-downloads-ipc", () => ({ setupBrowserDownloadsIPC: () => {} }));
vi.mock("../desktop/src/browser-permission-bar-ipc", () => ({ setupBrowserPermissionBarIPC: () => {} }));
vi.mock("../desktop/src/browser-chat-pages", () => ({
  closeChatViews: () => {}, restIdlePages: () => {}, startPageRestTimer: () => {}, wakeRestedPage: () => undefined,
}));
vi.mock("../desktop/src/embedded-chrome-identity", () => ({ prepareEmbeddedChromeIdentityForNavigation: () => Promise.resolve() }));
vi.mock("../desktop/src/in-app-browser", () => ({ markHumanNavigation: () => {} }));

import { setupBrowserIPC } from "../desktop/src/browser-ipc";
import { _resetCertTrustForTests } from "../desktop/src/browser-cert-proceed";

const LOOKALIKE = "https://lookalike.example/";
const publicJs = join(dirname(fileURLToPath(import.meta.url)), "../public/js");

/** A tab whose every page answers with a self-signed certificate. */
function selfSignedTab() {
  const listeners = new Map<string, Fn>();
  const loads: string[] = [];
  const wc = {
    id: 7,
    isDestroyed: () => false, isLoading: () => false, getURL: () => "", getTitle: () => "",
    navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    focus: () => {}, off: () => {},
    on: (name: string, fn: Fn) => { listeners.set(name, fn); },
    loadURL: async (url: string) => {
      loads.push(url);
      listeners.get("did-start-loading")?.();
      let accepted = false;
      h.certListener!({ preventDefault: () => {} }, wc, url, "net::ERR_CERT_AUTHORITY_INVALID",
        { fingerprint: "sha256/SELF" }, (ok: boolean) => { accepted = ok; });
      if (!accepted) listeners.get("did-fail-load")?.({}, -202, "ERR_CERT_AUTHORITY_INVALID", url, true);
    },
  };
  return { wc, loads };
}

let tab: ReturnType<typeof selfSignedTab>;

const settle = () => new Promise<void>((r) => setTimeout(r, 0));
const proceedButton = () => document.getElementById("browser-load-error-proceed");

async function agentNavigates(url: string) {
  await tab.wc.loadURL(url);
  await settle();
}
async function userTypes(address: string) {
  const input = document.getElementById("browser-url-input") as HTMLInputElement;
  input.value = address;
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await settle();
}
async function pressRetry() {
  const before = tab.loads.length;
  document.getElementById("browser-load-error-retry")!.click();
  await settle();
  expect(tab.loads.length).toBe(before + 1);
}
async function openFromLibrary(list: "bookmarks" | "history", url: string) {
  const library = (window as unknown as { laxBrowserLibrary: { render(b: unknown[], hist: unknown[]): void } }).laxBrowserLibrary;
  const entry = { id: "1", url, title: "Saved", ts: 1, addedBy: "agent" };
  library.render(list === "bookmarks" ? [entry] : [], list === "history" ? [entry] : []);
  const before = tab.loads.length;
  const open = [...document.querySelectorAll<HTMLButtonElement>(`#browser-library-${list} button`)].find((b) => b.textContent === "Open");
  open!.click();
  await settle();
  expect(tab.loads.slice(before)).toEqual([url]);
}

beforeEach(async () => {
  document.body.innerHTML = `
    <button id="side-tab-browser"></button>
    <div id="agent-feeds">
      <input id="browser-url-input" type="text">
      <div id="browser-library-panel"></div>
      <div id="browser-view-anchor"></div>
    </div>`;
  h.handlers.clear();
  h.rendererListeners.clear();
  _resetCertTrustForTests();
  tab = selfSignedTab();
  h.view = { webContents: tab.wc };
  h.mainWin = {
    isDestroyed: () => false,
    webContents: { getZoomFactor: () => 1, send: (channel, ...args) => h.rendererListeners.get(channel as string)?.({}, ...args) },
  };
  setupBrowserIPC();
  vi.resetModules();
  await import("../desktop/src/preload");
  // Same order as app.html.
  for (const file of ["browser-error-card.js", "browser-tab.js", "browser-library.js"]) {
    new Function(readFileSync(join(publicJs, file), "utf8"))();
  }
  await settle();
  // The view's load events reach the pane once main has wired them.
  h.handlers.get("browser-switch-view")!({ sender: h.mainWin.webContents }, "foreground");
});

describe("Proceed past an untrusted certificate needs an address the user typed", () => {
  it("Retry on a page the agent reached never earns it", async () => {
    await agentNavigates(LOOKALIKE);
    expect(document.getElementById("browser-load-error-retry")).not.toBeNull();
    expect(proceedButton()).toBeNull();
    await pressRetry();
    await pressRetry();
    expect(proceedButton()).toBeNull();
    expect(await h.handlers.get("browser-cert-proceed")!({ sender: h.mainWin.webContents }, "foreground")).toBe(false);
  });

  it("typing the address earns it, and Retry after that keeps it", async () => {
    await agentNavigates(LOOKALIKE);
    await pressRetry();
    await userTypes("lookalike.example/");
    expect(tab.loads.at(-1)).toBe(LOOKALIKE);
    expect(proceedButton()).not.toBeNull();
    await pressRetry();
    expect(proceedButton()).not.toBeNull();
  });

  it("Retry on the agent's page does not borrow it from another host the user typed", async () => {
    await userTypes("https://192.168.1.254/");
    expect(proceedButton()).not.toBeNull();
    await agentNavigates(LOOKALIKE);
    await pressRetry();
    expect(proceedButton()).toBeNull();
  });

  it.each(["bookmarks", "history"] as const)("Open in the library's %s does not earn it", async (list) => {
    await openFromLibrary(list, LOOKALIKE);
    expect(document.getElementById("browser-load-error-retry")).not.toBeNull();
    expect(proceedButton()).toBeNull();
  });

  it.each([undefined, null, false, "true", 1, {}])("main reads a typed flag of %j as not typed", async (typed) => {
    await h.handlers.get("browser-navigate")!({ sender: h.mainWin.webContents }, LOOKALIKE, typed);
    expect(tab.loads).toEqual([LOOKALIKE]);
    expect(proceedButton()).toBeNull();
  });

  it("a window other than the app's own cannot mark an address as typed", async () => {
    await h.handlers.get("browser-navigate")!({ sender: {} }, LOOKALIKE, true);
    expect(tab.loads).toEqual([]);
    await agentNavigates(LOOKALIKE);
    expect(proceedButton()).toBeNull();
  });
});
