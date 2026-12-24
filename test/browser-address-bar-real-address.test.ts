// @vitest-environment happy-dom
// The built-in browser's address bar names the page on screen unless the user
// has edited its text, and an abandoned edit gives way to the real address.
// Runs the real pane scripts on a stubbed preload bridge.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const js = join(dirname(fileURLToPath(import.meta.url)), "../public/js");
const sources = ["browser-tab-strip.js", "browser-library.js", "browser-tab.js"]
  .map((name) => readFileSync(join(js, name), "utf8"));

const HOME = "foreground";
const OTHER = "view-agent";
const BANK = "https://bank.example/";
const EVIL = "https://evil.example/";
const nav = (viewId: string, url: string) =>
  ({ viewId, url, title: "", canGoBack: false, canGoForward: false, loading: false, loadError: null });

let push: (state: ReturnType<typeof nav>) => void;
let poke: () => void;
let current: ReturnType<typeof nav>;
const bridge = {
  onNavState: (cb: typeof push) => { push = cb; },
  onViewsChanged: (cb: typeof poke) => { poke = cb; },
  getNavState: vi.fn(async () => current),
  listViews: vi.fn(async () => [nav(HOME, BANK), nav(OTHER, EVIL)]
    .map((v) => ({ ...v, attached: v.viewId === current.viewId, agentDriven: false }))),
  setVisible: vi.fn(async () => {}), setBounds: vi.fn(async () => {}),
  navigate: vi.fn(), navigateTyped: vi.fn(),
};

const bar = () => document.getElementById("browser-url-input") as HTMLInputElement;
const settle = () => new Promise<void>((resolve) => { setTimeout(resolve, 5); });
const press = (key: string) => bar().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
function type(text: string) {
  bar().focus();
  bar().value = text;
  bar().dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  document.body.innerHTML = `<div id="agent-feeds">
    <input id="browser-url-input"><div id="browser-view-switcher-slot"></div>
    <div id="browser-view-anchor"></div><div id="browser-library-panel"></div></div>`;
  current = nav(HOME, BANK);
  (window as unknown as { desktop: unknown }).desktop = { browser: bridge };
  for (const source of sources) new Function(source)();
  await settle();
  expect(bar().value).toBe(BANK);
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as unknown as { desktop?: unknown }).desktop;
});

const nothingNavigated = () => {
  expect(bridge.navigate).not.toHaveBeenCalled();
  expect(bridge.navigateTyped).not.toHaveBeenCalled();
};

describe("a focused bar the user has not edited", () => {
  it("follows the page, every time it changes", () => {
    bar().focus();
    push(nav(HOME, EVIL));
    expect(bar().value).toBe(EVIL);
    push(nav(HOME, "https://third.example/"));
    expect(bar().value).toBe("https://third.example/");
    expect(document.activeElement).toBe(bar());
    nothingNavigated();
  });

  it("follows the pane to another tab", async () => {
    bar().focus();
    current = nav(OTHER, EVIL);
    poke();
    await settle();
    expect(bar().value).toBe(EVIL);
    nothingNavigated();
  });

  it("keeps the whole address selected when it was", () => {
    bar().focus();
    bar().setSelectionRange(0, BANK.length);
    push(nav(HOME, "https://longer.example/path"));
    expect([bar().selectionStart, bar().selectionEnd]).toEqual([0, "https://longer.example/path".length]);
  });

  it("does not select an address that was not selected", () => {
    bar().focus();
    bar().setSelectionRange(3, 3);
    push(nav(HOME, EVIL));
    expect(bar().selectionStart).toBe(bar().selectionEnd);
  });

  it("ignores a tab that is not selected", () => {
    bar().focus();
    push(nav(OTHER, EVIL));
    expect(bar().value).toBe(BANK);
    bar().blur();
    expect(bar().value).toBe(BANK);
  });
});

describe("Enter on an address the user did not type is not sent as typed", () => {
  const sentUntyped = (url: string) => {
    expect(bridge.navigate.mock.calls).toEqual([[url]]);
    expect(bridge.navigateTyped).not.toHaveBeenCalled();
  };

  it("when the page moved under a focused bar", () => {
    bar().focus();
    push(nav(HOME, EVIL));
    press("Enter");
    sentUntyped(EVIL);
  });

  it("when the page moved before the bar was focused", () => {
    push(nav(HOME, EVIL));
    bar().focus();
    press("Enter");
    sentUntyped(EVIL);
  });

  it("when Escape restored the address", () => {
    type("exa");
    push(nav(HOME, EVIL));
    press("Escape");
    press("Enter");
    sentUntyped(EVIL);
  });

  // By design: text equal to the address already there cannot be told from it.
  it("when the text typed is the address already there", () => {
    push(nav(HOME, EVIL));
    type("exa");
    type(EVIL);
    press("Enter");
    sentUntyped(EVIL);
  });
});

describe("a bar the user is editing", () => {
  it.each(["exa", ""])("keeps the text %j while the page changes, and names the page once left", (text) => {
    type(text);
    push(nav(HOME, EVIL));
    push(nav(OTHER, "https://background.example/"));
    expect(bar().value).toBe(text);
    bar().blur();
    expect(bar().value).toBe(EVIL);
    nothingNavigated();
  });

  it("Escape restores the page's address, selected, and it follows the page again", () => {
    type("exa");
    push(nav(HOME, EVIL));
    press("Escape");
    expect(bar().value).toBe(EVIL);
    expect(document.activeElement).toBe(bar());
    expect([bar().selectionStart, bar().selectionEnd]).toEqual([0, EVIL.length]);
    push(nav(HOME, BANK));
    expect(bar().value).toBe(BANK);
    nothingNavigated();
  });

  it("Enter sends the typed address once, then the bar follows where the page went", () => {
    type("example.com");
    press("Enter");
    expect(bar().value).toBe("https://example.com");
    push(nav(HOME, "https://www.example.com/"));
    expect(bar().value).toBe("https://www.example.com/");
    bar().blur();
    expect(bridge.navigateTyped.mock.calls).toEqual([["https://example.com"]]);
    expect(bridge.navigate).not.toHaveBeenCalled();
  });

  it("Enter on the same submitted address again is not a second typed address", () => {
    type("self-signed.test");
    press("Enter");
    press("Enter");
    expect(bridge.navigateTyped.mock.calls).toEqual([["https://self-signed.test"]]);
    expect(bridge.navigate.mock.calls).toEqual([["https://self-signed.test"]]);
  });

  it("bookmarks the page on screen, not the abandoned text", () => {
    const fetched = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}"));
    vi.stubGlobal("apiFetch", fetched);
    type("exa");
    push(nav(HOME, EVIL));
    (window as unknown as { laxBrowserLibrary: { render(b: unknown[], h: unknown[]): void } }).laxBrowserLibrary.render([], []);
    const button = [...document.querySelectorAll<HTMLButtonElement>("#browser-library-panel button")]
      .find((b) => b.textContent === "Bookmark current page")!;
    button.focus(); // a real click moves the focus first
    button.click();
    const saved = fetched.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(saved?.[1]?.body))).toEqual({ url: EVIL });
  });
});
