// @vitest-environment happy-dom
//
// The App IDE keeps hearing its session after the chat socket reconnects.
// chat-ws.js makes a new socket per reconnect; the editor's listener and its
// subscription used to stay on the first one, so a build whose connection
// dropped showed "working" for ever.
//
// The page scripts are evaluated verbatim, in app.html's order, over a fake
// WebSocket. Only the server's frames and HTTP answers are made up.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const read = (file: string) => readFileSync(join(here, "../public/js", file), "utf8");

const SESSION = "ide-todo";
const RECONNECT_MS = 3000;

type Listener = (e: { data: string }) => void;

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static built: FakeSocket[] = [];
  readyState = FakeSocket.CONNECTING;
  sent: Array<Record<string, unknown>> = [];
  listeners: Listener[] = [];
  onopen: (() => void) | null = null;
  onmessage: Listener | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() { FakeSocket.built.push(this); }
  addEventListener(_type: string, fn: Listener) { if (!this.listeners.includes(fn)) this.listeners.push(fn); }
  removeEventListener(_type: string, fn: Listener) { this.listeners = this.listeners.filter((l) => l !== fn); }
  send(frame: string) { this.sent.push(JSON.parse(frame)); }
  close() { this.readyState = FakeSocket.CLOSING; }
  open() { this.readyState = FakeSocket.OPEN; this.onopen?.(); }
  drop() { this.readyState = FakeSocket.CLOSED; this.onclose?.({ code: 1006 }); }
  deliver(frame: Record<string, unknown>) {
    const e = { data: JSON.stringify(frame) };
    this.onmessage?.(e);
    for (const l of [...this.listeners]) l(e);
  }
  event(event: Record<string, unknown>, envelope: Record<string, unknown> = {}) {
    this.deliver({ type: "event", sessionId: SESSION, event, ...envelope });
  }
  subscribes(sessionId = SESSION) {
    return this.sent.filter((f) => f.type === "subscribe" && f.sessionId === sessionId);
  }
}

const FILES = [
  "shared-escape.js", "chat-tool-cards.js", "chat-stream-blocks.js", "chat-stream-reducer.js", "chat-stream-admit.js",
  "chat-stream-store.js", "chat-ws.js", "chat-helpers.js", "apps-ide-messaging.js", "apps-ide.js", "apps-ide-ws.js",
  "apps-ide-tools-files.js", "apps-ide-agents.js",
];

interface Page {
  connectChatWs(): void;
  retireChatWs(reason: string): void;
  enterIdeView(id: string, name: string, url: string | null, prompt?: string): void;
  exitIdeView(): void;
  ideSendToAgent(text: string): void;
  ideAddMessage(role: string, text: string): void;
}

let page: Page;
/** Frames the main chat's own handler received. */
let mainHeard: Array<Record<string, unknown>>;
let turnRunning: boolean;
let saved: Array<{ role: string; content: string }>;

function loadPage(): Page {
  const apiFetch = async (path: string) => {
    const body = path.endsWith("/status") ? { active: turnRunning }
      : path.startsWith("/api/sessions/") ? { messages: saved } : {};
    return { ok: true, json: async () => body };
  };
  const win: Record<string, unknown> = {
    addEventListener() {}, removeEventListener() {},
  };
  // Browser globals: what a script puts on `window` is a bare name to the next.
  const scope = new Proxy({} as Record<string, unknown>, {
    has: (_t, k) => typeof k === "string" && (k === "ChatStreamStore" || k in given),
    get: (_t, k) => (typeof k !== "string" ? undefined : k in given ? given[k] : win[k]),
  });
  const given: Record<string, unknown> = {
    window: win, WebSocket: FakeSocket, API: "", AUTH_TOKEN: "t", activeChat: { id: "main-chat" },
    location: { host: "localhost:3000", protocol: "http:" }, apiFetch,
    fetch: async () => ({ ok: true, json: async () => [] }),
    handleChatWsMessage: (e: { data: string }) => { mainHeard.push(JSON.parse(e.data)); },
    handleDurableApprovalReply: () => false, rediscoverPendingApprovals: async () => {},
    pickerOff() {}, loadApps() {}, agentFrameTargetFor: async () => ({ url: "about:blank" }), thinkingPhrase: () => "Thinking",
    sanitizeHtml: (h: string) => h, md: (t: string) => t, console: { ...console, log() {}, warn() {} },
  };
  const tail = "\nreturn { connectChatWs, retireChatWs, enterIdeView, exitIdeView, ideSendToAgent, ideAddMessage };";
  return new Function("scope", `with (scope) { return (function () {\n${FILES.map(read).join("\n")}${tail}\n})(); }`)(scope) as Page;
}

const sockets = () => FakeSocket.built;
const enter = () => page.enterIdeView("todo", "Todo", null);
/** Lets the page's fetches settle. */
const settle = () => vi.advanceTimersByTimeAsync(0);
const statusText = () => document.querySelector("#ide-status-bar .ide-status-text")!.textContent;
const texts = (role: string) => [...document.querySelectorAll(`.ide-msg.${role}`)]
  .map((el) => (el.querySelector(".ide-text") ?? el).textContent);
const cards = () => [...document.querySelectorAll<HTMLElement>(".tool-card")]
  .reduce((n, c) => n + Number(c.dataset.callCount), 0);

function connect(): FakeSocket {
  page.connectChatWs();
  const ws = sockets().at(-1)!;
  ws.open();
  return ws;
}
function reconnect(): FakeSocket {
  sockets().at(-1)!.drop();
  vi.advanceTimersByTime(RECONNECT_MS);
  const ws = sockets().at(-1)!;
  ws.open();
  return ws;
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.built = [];
  mainHeard = [];
  turnRunning = true;
  saved = [];
  localStorage.clear();
  document.body.innerHTML = '<div id="ide-status-bar"></div><div id="ide-chat-messages"></div>';
  page = loadPage();
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe("the editor's session across reconnects", () => {
  it("is subscribed on each new socket and each message is handled once", () => {
    const one = connect();
    enter();
    expect(one.subscribes()).toHaveLength(1);
    one.event({ type: "stream", delta: "a" });
    expect(texts("assistant")).toEqual(["a"]);

    const two = reconnect();
    expect(two).not.toBe(one);
    expect(two.subscribes()).toEqual([{ type: "subscribe", sessionId: SESSION }]);
    two.event({ type: "stream", delta: "b" });
    expect(texts("assistant")).toEqual(["ab"]);

    const three = reconnect();
    expect(three.subscribes()).toHaveLength(1);
    three.event({ type: "stream", delta: "c" });
    expect(texts("assistant")).toEqual(["abc"]);
    expect([one, two, three].map((s) => s.listeners.length)).toEqual([0, 0, 1]);
  });

  it("is not picked up again once the editor is left", () => {
    connect();
    enter();
    page.exitIdeView();
    const two = reconnect();
    expect(two.listeners).toHaveLength(0);
    expect(two.subscribes()).toHaveLength(0);
  });

  it.each([
    ["between sockets", () => { connect().drop(); }],
    ["while a socket is connecting", () => { page.connectChatWs(); }],
  ])("entered %s, it is heard once from the moment the socket opens", (_when, arrange) => {
    arrange();
    enter();
    vi.advanceTimersByTime(RECONNECT_MS);
    const ws = sockets().at(-1)!;
    ws.open();
    expect(ws.subscribes()).toHaveLength(1);
    ws.event({ type: "stream", delta: "x" });
    expect(texts("assistant")).toEqual(["x"]);
  });

  it("left and entered again, on one socket or across a retired one, is heard once", () => {
    const one = connect();
    enter();
    page.exitIdeView();
    enter();
    one.event({ type: "stream", delta: "x" });
    expect(texts("assistant")).toEqual(["x"]);

    // A retired socket whose peer never answered the close still delivers.
    page.retireChatWs("half-open");
    page.exitIdeView();
    enter();
    vi.advanceTimersByTime(RECONNECT_MS);
    const two = sockets().at(-1)!;
    two.open();
    one.event({ type: "stream", delta: "late" });
    two.event({ type: "stream", delta: "y" });
    expect(texts("assistant")).toEqual(["y"]);
  });

  it("leaves the main chat's subscription and messages as they were", () => {
    connect();
    enter();
    const two = reconnect();
    expect(two.subscribes("main-chat")).toHaveLength(1);
    two.deliver({ type: "event", sessionId: "main-chat", event: { type: "stream", delta: "hi" } });
    expect(mainHeard).toHaveLength(1);
    expect(texts("assistant")).toEqual([]);
  });
});

describe("a turn that was running when the connection dropped", () => {
  const start = { type: "chat_op_started", opId: "op1" };
  const tool = (id: string) => ({ type: "tool_start", toolName: "write", toolCallId: id, args: { path: id } });
  const toolEnd = (id: string) => ({ type: "tool_end", toolName: "write", toolCallId: id, result: "ok", allowed: true });
  const snapshot = { type: "session_snapshot", sessionId: SESSION, liveOpIds: [], messageCount: 0 };

  function begin(): FakeSocket {
    const one = connect();
    enter();
    page.ideAddMessage("user", "make it blue");
    page.ideSendToAgent("prefix make it blue");
    one.event(start);
    one.event({ type: "stream", delta: "Working", opId: "op1" });
    one.event(tool("t1"));
    one.event(toolEnd("t1"));
    return one;
  }
  /** What the server replays on subscribe (src/chat-ws/replay.ts). */
  function replay(ws: FakeSocket, text: string, rest: Array<Record<string, unknown>>) {
    ws.event(start);
    ws.event({ type: "stream", replace: true, text: "" }, { _replay: true });
    ws.event({ type: "stream", delta: text }, { _replay: true });
    for (const ev of rest) ws.event(ev);
    ws.deliver(snapshot);
  }

  it("continues with nothing drawn twice", async () => {
    begin();
    const two = reconnect();
    replay(two, "Working on it", [tool("t1"), toolEnd("t1"), tool("t2")]);
    // The op log's shorter copy, for the main chat's reconnect_op.
    two.event({ type: "stream", replace: true, text: "Work" }, { _opId: "op1", _replay: true });
    await settle();
    two.event({ type: "stream", delta: "!", opId: "op1" });
    expect(texts("assistant")).toEqual(["Working on it!"]);
    expect(cards()).toBe(2);
    two.event({ type: "done", opId: "op1" });
    expect(statusText()).toBe("Done (2 tools)");
  });

  it("does not show an error again that it showed before the drop", async () => {
    const one = begin();
    one.event({ type: "error", message: "adapter_retry: 1/3" });
    one.event({ type: "stream", delta: "Again" });
    const two = reconnect();
    replay(two, "Again", [{ type: "error", message: "adapter_retry: 1/3" }]);
    await settle();
    expect(texts("assistant").filter((t) => t!.includes("adapter_retry"))).toHaveLength(1);
  });

  it("finished during the gap: the replayed end settles it, once", async () => {
    begin();
    const two = reconnect();
    turnRunning = false;
    replay(two, "All blue now", [tool("t1"), toolEnd("t1"), { type: "done" }]);
    two.event({ type: "done" }, { _opId: "op1", _seq: 9 });
    two.event({ type: "stream", replace: true, text: "All blue now" }, { _opId: "op1", _replay: true });
    await settle();
    expect(texts("assistant")).toEqual(["All blue now"]);
    expect(statusText()).toBe("Done (1 tool)");
  });

  it("finished too long ago to be replayed: the saved reply is shown", async () => {
    begin();
    const two = reconnect();
    turnRunning = false;
    saved = [{ role: "user", content: "prefix make it blue" }, { role: "assistant", content: "All blue now" }];
    two.deliver(snapshot);
    await settle();
    expect(texts("assistant")).toEqual(["All blue now"]);
    expect(statusText()).toBe("Done");
  });

  it("ended with no saved reply: says so, and keeps what was on screen", async () => {
    begin();
    const two = reconnect();
    turnRunning = false;
    saved = [{ role: "user", content: "an older message" }, { role: "assistant", content: "an older reply" }];
    two.deliver(snapshot);
    await settle();
    expect(texts("user")).toEqual(["make it blue"]);
    expect(texts("assistant")).toEqual(["Working"]);
    expect(statusText()).toContain("no reply was saved");
  });

  it("a turn sent after the reconnect is not judged by the check", async () => {
    connect();
    enter();
    const two = reconnect();
    page.ideSendToAgent("new");
    turnRunning = false; // the server has not registered it yet
    two.deliver(snapshot);
    await settle();
    expect(statusText()).toContain("Thinking");
  });
});
