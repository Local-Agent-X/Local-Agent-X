// @vitest-environment happy-dom
// The Browser panel outside the desktop app: public/js/browser-live-bridge.js
// stands in for window.desktop.browser over /ws/browser, and browser-tab.js
// drives it as it drives the desktop. Real module sources, a fake socket.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = (name: string) => readFileSync(join(process.cwd(), "public", "js", name), "utf-8");
type Win = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const w = window as unknown as Win;

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0; sent: Array<Record<string, unknown>> = [];
  onopen?: () => void; onmessage?: (e: { data: string }) => void; onclose?: () => void;
  constructor(readonly url: string, readonly protocols: string[]) { FakeSocket.all.push(this); }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  open() { this.readyState = 1; this.onopen?.(); }
  get(message: object) { this.onmessage?.({ data: JSON.stringify(message) }); }
}
const run = (name: string) => { new Function(source(name))(); };
const openState = (over = {}) => ({
  type: "state", chat: "c1", browser: "open", held: false, dialog: null, dropdown: null,
  tabs: [{ viewId: "view-c1-live-1", url: "https://a.test/", title: "A", attached: true, agentDriven: true }],
  nav: { viewId: "view-c1-live-1", url: "https://a.test/", title: "A", canGoBack: false, canGoForward: false, loading: false, loadError: null }, ...over,
});

let chatEvent: (id: string, entry: unknown, ev: object) => void;
beforeEach(() => {
  FakeSocket.all = [];
  document.body.innerHTML = `<div id="browser-tab-body"><div id="browser-view-anchor"></div></div>`;
  delete w.desktop; delete w.laxLiveBrowser;
  w.AUTH_TOKEN = "test-token"; w.WebSocket = FakeSocket;
  w.ChatStreamStore = { subscribeAll: (cb: typeof chatEvent) => { chatEvent = cb; } };
  vi.stubGlobal("AUTH_TOKEN", "test-token"); vi.stubGlobal("WebSocket", FakeSocket); vi.stubGlobal("ChatStreamStore", w.ChatStreamStore);
  run("browser-live-input.js"); run("browser-live-bridge.js");
});
const live = () => w.laxLiveBrowser;
const show = () => { live().bindChat("c1"); live().setVisible(true); FakeSocket.all[0].open(); return FakeSocket.all[0]; };

describe("browser-live-bridge", () => {
  it("stays out of the way in the desktop app", () => {
    delete w.laxLiveBrowser; w.desktop = { browser: {} };
    run("browser-live-bridge.js");
    expect(w.laxLiveBrowser).toBeUndefined();
  });
  it("offers every bridge call the panel's two controllers make without a guard", () => {
    const used = new Set([...(source("browser-tab.js") + source("browser-session-bind.js")).matchAll(/bridge\.(\w+)\(/g)].map((m) => m[1]));
    const all = source("browser-tab.js") + source("browser-session-bind.js");
    const missing = [...used].filter((name) => typeof live()[name] !== "function" && !new RegExp(`(if \\(|&& |!)bridge\\.${name}\\b(?!\\()`).test(all));
    expect(missing).toEqual([]);
  });
  it("connects only once the panel shows, for the chat it is on", () => {
    live().bindChat("c1");
    expect(FakeSocket.all).toHaveLength(0);
    const socket = show();
    expect(socket.url).toMatch(/\/ws\/browser$/);
    expect(socket.protocols).toEqual(["lax-auth", "test-token"]);
    expect(socket.sent).toEqual([{ t: "chat", chat: "c1" }, { t: "show", visible: true }]);
  });
  it("says who has the browser, and hands it back", () => {
    const socket = show();
    socket.get(openState());
    expect(document.querySelector(".browser-live-who")!.textContent).toContain("Click the page to take over");
    socket.get(openState({ held: true }));
    expect(document.querySelector(".browser-live-who")!.textContent).toContain("You have the browser");
    (document.querySelector(".browser-live-bar button") as HTMLButtonElement).click();
    expect(socket.sent.at(-1)).toEqual({ t: "handback" });
  });
  it("ignores a state for the chat it just left", () => {
    const socket = show();
    live().bindChat("c2");
    socket.get(openState());
    expect(live().listViews()).toEqual([]);
  });
  it("draws a dropdown's options as text and sends the choice", () => {
    const socket = show();
    socket.get(openState({ dropdown: { selected: 0, options: [{ label: "<b>x</b>", disabled: false }, { label: "L", disabled: false }] } }));
    const options = document.querySelectorAll<HTMLButtonElement>(".browser-live-list button");
    expect(options[0].textContent).toBe("<b>x</b>");
    options[1].click();
    expect(socket.sent.at(-1)).toEqual({ t: "option", index: 1 });
  });
  it("comes up for the agent's first page in this chat only, and once", () => {
    const surfaced = vi.fn();
    live().onAgentSurfaced(surfaced);
    const socket = show();
    const asked = () => socket.sent.filter((m) => m.t === "where").length;
    chatEvent("other", null, { type: "tool_start", toolName: "browser" });
    expect(asked()).toBe(0);
    chatEvent("c1", null, { type: "tool_start", toolName: "browser" });
    chatEvent("c1", null, { type: "tool_start", toolName: "browser" });
    expect(asked()).toBe(1);
    socket.get({ type: "where", desktop: true });
    expect(surfaced).not.toHaveBeenCalled();
    socket.get({ type: "where", desktop: false });
    expect(surfaced).toHaveBeenCalledTimes(1);
  });
});

describe("browser-live-input keys", () => {
  const chord = (init: KeyboardEventInit) => w.laxBrowserLiveInput.chordOf(new KeyboardEvent("keydown", init));
  it("sends named keys and shortcuts, a Mac's Command as Control, and leaves text to the text box", () => {
    expect(chord({ key: "Enter" })).toBe("Enter");
    expect(chord({ key: "a", metaKey: true })).toBe("Control+a");
    expect(chord({ key: "ArrowLeft", shiftKey: true })).toBe("Shift+ArrowLeft");
    expect(chord({ key: "a" })).toBeNull();
    expect(chord({ key: "Shift", shiftKey: true })).toBeNull();
  });
});
