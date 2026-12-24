// @vitest-environment happy-dom
// Closing the tab on screen in the built-in browser: the tab that takes its
// place owns the address, the history buttons, the loading state, the error
// card and what "Bookmark current page" saves. Runs the real pane scripts in
// app.html order on a stub of the preload bridge that answers as
// desktop/src/browser-ipc.ts does: closing the current view falls back to the
// home view, pushes that view's nav-state BEFORE the close resolves, and a view
// under its error card is not attached. Every message takes a millisecond each
// way and arrives in order, so a list asked for on the pool-change poke comes
// back after the close has resolved, as it does between two processes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const js = join(dirname(fileURLToPath(import.meta.url)), "../public/js");
const sources = ["browser-tab-strip.js", "browser-error-card.js", "browser-library.js", "browser-tab.js"]
  .map((name) => readFileSync(join(js, name), "utf8"));

interface LoadError { code: number; description: string; url: string; canProceed?: boolean }
interface View {
  viewId: string; url: string; title: string; canGoBack: boolean; canGoForward: boolean;
  loading: boolean; loadError: LoadError | null;
}

type Listed = Pick<View, "viewId" | "url" | "title"> & { attached: boolean; agentDriven: boolean };

const HOME = "foreground";
const view = (viewId: string, url: string, over: Partial<View> = {}): View =>
  ({ viewId, url, title: "", canGoBack: false, canGoForward: false, loading: false, loadError: null, ...over });
const refused = (url: string): LoadError => ({ code: -102, description: "ERR_CONNECTION_REFUSED", url });

const trip = () => new Promise<void>((resolve) => { setTimeout(resolve, 1); });
/** A call to the main process: it runs there one trip later and answers after another. */
const invoke = <Args extends unknown[], Result>(handler: (...args: Args) => Result) =>
  vi.fn(async (...args: Args): Promise<Result> => {
    await trip();
    const result = handler(...args);
    await trip();
    return result;
  });

/** The desktop's side of the bridge, with `current` on screen. */
function desktop(views: View[], current: string) {
  let push: (state: View) => void = () => {};
  let poke: () => void = () => {};
  const send = (state: View) => { const sent = { ...state }; void trip().then(() => push(sent)); };
  const sendPoke = () => { void trip().then(() => poke()); };
  const find = (id: string) => views.find((v) => v.viewId === id);
  const main = {
    current,
    attached: current as string | null,
    /** The address in the bar each time the pane was shown; null for a hide. */
    shownWith: [] as Array<string | null>,
    onNavState: (cb: typeof push) => { push = cb; },
    onViewsChanged: (cb: typeof poke) => { poke = cb; },
    getNavState: invoke((): View => ({ ...(find(main.current) ?? view(main.current, "")) })),
    listViews: invoke((): Listed[] => views.map(({ viewId, url, title }): Listed =>
      ({ viewId, url, title, attached: viewId === main.attached, agentDriven: false }))),
    switchView: invoke((id: string): View | null => {
      const target = find(id);
      if (!target) return null;
      main.current = id;
      if (main.attached) main.attached = id;
      send(target);
      return { ...target };
    }),
    closeView: invoke((id: string) => {
      const at = views.findIndex((v) => v.viewId === id);
      if (at < 0) return false;
      const wasAttached = main.attached === id;
      const wasCurrent = main.current === id;
      views.splice(at, 1);
      if (wasAttached) main.attached = null;
      if (wasCurrent) main.current = HOME;
      if (wasCurrent && wasAttached) main.showCurrent();
      sendPoke();
      return true;
    }),
    showCurrent: () => {
      if (!find(main.current)) views.push(view(main.current, ""));
      main.attached = main.current;
      send(find(main.current)!);
    },
    setVisible: invoke((on: boolean) => {
      main.shownWith.push(on ? byId<HTMLInputElement>("browser-url-input").value : null);
      if (!on) main.attached = null;
      else if (!main.attached) { main.showCurrent(); sendPoke(); }
    }),
    setBounds: vi.fn(async () => {}),
    navigate: vi.fn(), navigateTyped: vi.fn(), goBack: vi.fn(), goForward: vi.fn(), reload: vi.fn(), stop: vi.fn(),
    send,
  };
  return main;
}

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const settle = () => vi.advanceTimersByTimeAsync(100); // well under the 2 s poll
const activeTab = () => document.querySelector(".browser-strip-tab.active")?.getAttribute("data-view-id") ?? null;
const onScreen = () => ({
  address: byId<HTMLInputElement>("browser-url-input").value,
  back: !byId<HTMLButtonElement>("browser-nav-back").disabled,
  forward: !byId<HTMLButtonElement>("browser-nav-fwd").disabled,
  reload: byId("browser-nav-reload").textContent,
  card: byId("browser-view-anchor").textContent,
  tab: activeTab(),
});

async function open(main: ReturnType<typeof desktop>) {
  (window as unknown as { desktop: unknown }).desktop = { browser: main };
  for (const source of sources) new Function(source)();
  (window as unknown as { laxBrowserTab: { onTabShown(): void } }).laxBrowserTab.onTabShown();
  await settle();
}

async function closeTab(viewId: string) {
  document.querySelector<HTMLElement>(`[data-close-view-id="${viewId}"]`)!.click();
  await settle();
}

const A = (over: Partial<View> = {}) => view("user-1", "https://a.example/", { canGoBack: true, canGoForward: true, ...over });
const B = (over: Partial<View> = {}) => view(HOME, "https://b.example/", over);

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  document.body.innerHTML = `
    <div id="agent-feeds"><div id="browser-tab-body">
      <button id="browser-nav-back"></button><button id="browser-nav-fwd"></button><button id="browser-nav-reload"></button>
      <input id="browser-url-input"><div id="browser-view-switcher-slot"></div><div id="browser-view-anchor"></div>
      <div id="browser-library-panel"></div>
    </div></div>`;
  byId("browser-view-anchor").getBoundingClientRect = () => new DOMRect(0, 0, 400, 300);
});
afterEach(() => {
  (window as unknown as { laxBrowserTab: { onTabHidden(): void } }).laxBrowserTab.onTabHidden();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (window as unknown as { desktop?: unknown }).desktop;
});

describe("closing the browser tab on screen", () => {
  it("hands the address and the history buttons to the tab now shown", async () => {
    const main = desktop([B(), A()], "user-1");
    await open(main);
    expect(onScreen()).toMatchObject({ address: "https://a.example/", back: true, forward: true, tab: "user-1" });
    await closeTab("user-1");
    expect(onScreen()).toEqual({ address: "https://b.example/", back: false, forward: false, reload: "↻", card: "", tab: HOME });
    expect(main.navigate).not.toHaveBeenCalled();
    expect(main.navigateTyped).not.toHaveBeenCalled();
  });

  it("shows the next tab's own history and loading state", async () => {
    await open(desktop([B({ canGoBack: true, loading: true }), A({ canGoBack: false })], "user-1"));
    await closeTab("user-1");
    expect(onScreen()).toMatchObject({ address: "https://b.example/", back: true, forward: false, reload: "✕" });
  });

  it("drops the closed tab's loading state", async () => {
    await open(desktop([B(), A({ loading: true })], "user-1"));
    expect(onScreen().reload).toBe("✕");
    await closeTab("user-1");
    expect(onScreen().reload).toBe("↻");
  });

  it("bookmarks the page now shown", async () => {
    const fetched = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}"));
    vi.stubGlobal("apiFetch", fetched);
    await open(desktop([B(), A()], "user-1"));
    await closeTab("user-1");
    (window as unknown as { laxBrowserLibrary: { render(b: unknown[], h: unknown[]): void } }).laxBrowserLibrary.render([], []);
    [...document.querySelectorAll<HTMLButtonElement>("#browser-library-panel button")]
      .find((b) => b.textContent === "Bookmark current page")!.click();
    const saved = fetched.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(saved?.[1]?.body))).toEqual({ url: "https://b.example/" });
  });

  it("clears the closed tab's error card and shows the page under it", async () => {
    const main = desktop([B(), A({ loadError: refused("https://a.example/") })], "user-1");
    await open(main);
    expect(onScreen().card).toContain("https://a.example/");
    expect(main.attached).toBeNull();
    await closeTab("user-1");
    expect(onScreen()).toMatchObject({ address: "https://b.example/", card: "", tab: HOME });
    expect(main.attached).toBe(HOME);
  });

  it("follows the desktop's current view, not the first in the list, when the closed tab was under its card", async () => {
    const main = desktop([view("user-2", "https://c.example/"), B(), A({ loadError: refused("https://a.example/") })], "user-1");
    await open(main);
    main.shownWith = [];
    await closeTab("user-1");
    expect(main.shownWith).toEqual(["https://b.example/"]);
    expect(onScreen()).toMatchObject({ address: "https://b.example/", card: "", tab: HOME });
  });

  it("shows the next tab's own error card", async () => {
    await open(desktop([B({ loadError: refused("https://b.example/") }), A()], "user-1"));
    expect(onScreen().card).toBe("");
    await closeTab("user-1");
    expect(onScreen().card).toContain("https://b.example/");
  });

  it("does not leave the closed tab's Proceed button on a tab that failed on the same address", async () => {
    const failure = { code: -202, description: "ERR_CERT_AUTHORITY_INVALID", url: "https://same.example/" };
    await open(desktop([B({ loadError: failure }), A({ loadError: { ...failure, canProceed: true } })], "user-1"));
    expect(onScreen().card).toContain("Proceed");
    await closeTab("user-1");
    expect(onScreen().card).toContain("https://same.example/");
    expect(onScreen().card).not.toContain("Proceed");
  });

  it.each([["loaded", null], ["under its error card", refused("https://a.example/")]])(
    "leaves an empty bar when the last tab closes (%s)", async (_name, loadError) => {
      await open(desktop([A({ loadError })], "user-1"));
      await closeTab("user-1");
      expect(onScreen()).toEqual({ address: "", back: false, forward: false, reload: "↻", card: "", tab: HOME });
    });
});

describe("what closing must not disturb", () => {
  it("changes nothing on screen when another tab closes", async () => {
    const main = desktop([B(), A({ loadError: refused("https://a.example/") })], "user-1");
    await open(main);
    const before = onScreen();
    main.getNavState.mockClear();
    main.setVisible.mockClear();
    await closeTab(HOME);
    expect(onScreen()).toEqual(before);
    expect(main.getNavState).not.toHaveBeenCalled();
    expect(main.setVisible).not.toHaveBeenCalled();
  });

  it("keeps the tab the user picks while the close settles", async () => {
    const main = desktop([B(), A(), view("user-2", "https://c.example/")], "user-1");
    await open(main);
    document.querySelector<HTMLElement>('[data-close-view-id="user-1"]')!.click();
    document.querySelector('[data-view-id="user-2"]')!.dispatchEvent(new PointerEvent("pointerdown", { button: 0, bubbles: true }));
    await settle();
    expect(onScreen()).toMatchObject({ address: "https://c.example/", tab: "user-2" });
  });

  it("switching by hand still fills the bar", async () => {
    await open(desktop([B(), A()], "user-1"));
    document.querySelector(`[data-view-id="${HOME}"]`)!.dispatchEvent(new PointerEvent("pointerdown", { button: 0, bubbles: true }));
    await settle();
    expect(onScreen()).toMatchObject({ address: "https://b.example/", back: false, forward: false, tab: HOME });
  });
});

it("a switch to a tab that vanished gives the bar back to the tab on screen", async () => {
  const views = [B(), A()];
  const main = desktop(views, "user-1");
  await open(main);
  main.switchView.mockImplementationOnce(invoke((): View | null => {
    views.splice(0, 1);
    views[0].url = "https://a.example/moved";
    main.send(views[0]); // arrives while the vanished tab is selected
    return null;
  }));
  document.querySelector(`[data-view-id="${HOME}"]`)!.dispatchEvent(new PointerEvent("pointerdown", { button: 0, bubbles: true }));
  await settle();
  expect(onScreen()).toMatchObject({ address: "https://a.example/moved", back: true, tab: "user-1" });
});
