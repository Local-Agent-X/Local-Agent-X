// @vitest-environment happy-dom
/// <reference lib="dom" />
/**
 * The real send path (public/js/chat-send.js, chat-send-ws.js,
 * chat-send-http.js) and the real socket dispatcher (chat-ws-handler.js) with
 * the real chat box composer (chat-input-history/boot.js), over stand-in
 * transports: a message becomes Up/Down history only on the server's
 * acknowledgment of its id, a send that ends without one goes back to the box,
 * a chat switch during an upload sends nothing, and a closed socket keeps an
 * inject in the box.
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { runInThisContext } from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const src = (f: string) => readFileSync(join(here, "../public/js", f), "utf8");
// As page scripts: their top-level `let`s and functions are shared, as on the page.
const page = (code: string) => runInThisContext(code);

type Ev = Record<string, unknown>;
type Chat = { id: string; title?: string; messages: Array<Record<string, unknown>> };
const g = globalThis as unknown as Record<string, any>;
const W = window as unknown as Record<string, any>;

let frames: Ev[];
let dispatched: Ev[];
let doneSubscribers: Map<string, (entry: { status: string }) => void>;
let streaming: Set<string>;
let fetchBodies: Ev[];
let sseEvents: Ev[];
let input: HTMLTextAreaElement;

function setOpen(c: Chat | null) {
  g.__next = c;
  page("activeChat = globalThis.__next;");
}
function chatsNow(): Chat[] { return page("chats") as Chat[]; }
function addChat(id: string, sentTexts: string[] = []): Chat {
  const c: Chat = { id, title: id, messages: [] };
  for (const t of sentTexts) c.messages.push({ role: "user", content: t }, { role: "assistant", content: "ok" });
  chatsNow().push(c);
  return c;
}
/** selectChat's part that matters here: the open chat, then the lifecycle hook. */
function select(c: Chat | null) { setOpen(c); W.laxComposer.syncScope(); }
function pending(): Array<Record<string, unknown>> { return page("pendingUploads") as Array<Record<string, unknown>>; }
function press(key: string) {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  input.dispatchEvent(e);
  return e.defaultPrevented;
}
function wsEvent(sessionId: string, event: Ev, extra: Ev = {}) {
  g.dispatchChatWsMessage({ type: "event", sessionId, event, ...extra });
}
function endTurn(sessionId: string) { doneSubscribers.get(sessionId)?.({ status: "done" }); }
const toast = () => document.getElementById("control-error-toast")?.textContent ?? "";
const chatFrames = () => frames.filter((f) => f.type === "chat");

beforeAll(async () => {
  document.body.innerHTML = '<textarea id="msg-input"></textarea><div id="messages"></div><button id="send-btn"></button><button id="stop-btn"></button><div id="upload-previews"></div>';
  input = document.getElementById("msg-input") as HTMLTextAreaElement;
  page("let activeChat = null; let chats = []; let pendingUploads = []; let userScrolledUp = false; let chatWs = null; let ttsSentenceBuffer = ''; const API = ''; const AUTH_TOKEN = 't';");
  W.__uploadContexts = { main: { getState: () => page("pendingUploads"), setState: (l: unknown) => { g.__l = l; page("pendingUploads = globalThis.__l;"); } } };
  Object.assign(g, {
    renderUploadPreviews: () => {}, saveChats: () => {}, renderSidebar: () => {}, stopSpeaking: () => {}, detectMood: () => {},
    updateContextBar: () => {}, flushTTS: () => {}, renderMessages: () => {}, finalizeLiveMessageInPlace: () => true,
    broadcastChatUserMessage: () => {}, thinkingHTML: () => "", rerenderLiveMessage: () => {}, _findStreamingBodyEl: () => null,
    addMessageEl: () => { const el = document.createElement("div"); el.innerHTML = '<div class="msg-body"></div>'; return el; },
    newChat: () => { const c = addChat("chat-new-" + chatsNow().length); select(c); },
    handleProcessRelayDelivery: () => false,
    dispatchBgOpEvent: () => false,
    dispatchChatStreamEvent: (m: Ev) => { dispatched.push(m); return true; },
    attachLearningNotices: () => {},
  });
  g.ChatStreamStore = {
    isStreaming: (id: string) => streaming.has(id),
    startTurn: () => {}, endTurn: () => {}, get: () => null, bumpActivity: () => {},
    isSupersededFrame: () => false, setSidebarActive: () => {},
    promoteLiveToMessages: () => null,
    addInject: () => true,
    subscribe: (id: string, fn: (entry: { status: string }) => void) => { doneSubscribers.set(id, fn); return () => doneSubscribers.delete(id); },
  };
  g.fetch = async (_url: string, init: { body: string }) => {
    fetchBodies.push(JSON.parse(init.body));
    const body = sseEvents.map((e) => `data: ${JSON.stringify(e)}\n`).join("");
    const bytes = new TextEncoder().encode(body);
    let read = false;
    return { ok: true, body: { getReader: () => ({ read: async () => (read ? { done: true, value: undefined } : (read = true, { done: false, value: bytes })) }) } };
  };
  for (const f of ["chat-message-echo.js", "chat-ws-handler.js", "chat-send-ws.js", "chat-send-http.js", "chat-send.js", "chat-slash-popup.js"]) page(src(f));
  await import("../public/js/chat-input-history/boot.js");
});

function openSocket() {
  const ws = { readyState: 1, send: (s: string) => { frames.push(JSON.parse(s)); } };
  g.__ws = ws;
  page("chatWs = globalThis.__ws;");
  W.chatWsLastPong = Date.now();
}
function closeSocket() { page("chatWs = { readyState: 3, send() { throw new Error('closed'); } };"); }

beforeEach(() => {
  frames = []; dispatched = []; fetchBodies = []; sseEvents = [];
  doneSubscribers = new Map(); streaming = new Set();
  openSocket();
  page("chats.length = 0;");
  select(null);
  input.value = "";
  W.__uploadContexts.main.setState([]);
  document.getElementById("control-error-toast")?.remove();
});

describe("over the WebSocket", () => {
  it("sends the message under an id, and records it only on the server's acknowledgment of that id", async () => {
    const a = addChat("chat-a"); select(a);
    input.value = "hello there";
    await g.sendMessage();
    const [frame] = chatFrames();
    expect(frame).toMatchObject({ type: "chat", sessionId: "chat-a", message: "hello there" });
    expect(typeof frame.clientMessageId).toBe("string");
    expect(input.value).toBe("");
    expect(press("ArrowUp")).toBe(false);
    // Replayed, for another chat, for another id: none of these is the answer.
    wsEvent("chat-a", { type: "message_accepted", clientMessageId: frame.clientMessageId }, { _replay: true });
    wsEvent("chat-b", { type: "message_accepted", clientMessageId: frame.clientMessageId });
    wsEvent("chat-a", { type: "message_accepted", clientMessageId: "someone-else" });
    wsEvent("chat-a", { type: "user_message", text: "hello there" });
    expect(press("ArrowUp")).toBe(false);
    wsEvent("chat-a", { type: "message_accepted", clientMessageId: frame.clientMessageId });
    wsEvent("chat-a", { type: "message_accepted", clientMessageId: frame.clientMessageId });
    expect(dispatched.filter((m) => (m.event as Ev).type === "message_accepted")).toEqual([]);
    expect(press("ArrowUp")).toBe(true);
    expect(input.value).toBe("hello there");
    expect(press("ArrowUp")).toBe(false);
    endTurn("chat-a");
    expect(toast()).toBe("");
  });

  it("a turn that ends without the acknowledgment puts the message back in its box", async () => {
    const a = addChat("chat-a"); select(a);
    input.value = "busy, refused";
    await g.sendMessage();
    expect(input.value).toBe("");
    endTurn("chat-a");
    expect(input.value).toBe("busy, refused");
    expect(toast()).toMatch(/wasn't sent/);
    input.value = "";
    expect(press("ArrowUp")).toBe(false);
  });

  it("switching chats while an upload finishes sends nothing and empties nothing", async () => {
    const a = addChat("chat-a"); const b = addChat("chat-b"); select(a);
    input.value = "with the file";
    let finish!: () => void;
    const upload = new Promise<void>((r) => { finish = r; });
    pending().push({ name: "f.txt", size: 1, type: "text/plain", isImage: false, url: null, localPath: null, _uploadPromise: upload });
    const sending = g.sendMessage();
    await Promise.resolve();
    select(b);
    input.value = "B's own draft";
    pending()[0] && (pending()[0].url = "/x");
    finish();
    await sending;
    expect(chatFrames()).toEqual([]);
    expect(input.value).toBe("B's own draft");
    expect(toast()).toMatch(/chat changed/);
    select(a);
    expect(input.value).toBe("with the file");
    expect(pending().map((f) => f.name)).toEqual(["f.txt"]);
  });

  it("a message typed mid-turn waits for inject_queued; a closed socket keeps it in the box", async () => {
    const a = addChat("chat-a"); select(a);
    streaming.add("chat-a");
    closeSocket();
    input.value = "not now";
    await g.sendMessage();
    expect(input.value).toBe("not now");
    expect(toast()).toMatch(/connection to the agent is down/);
    openSocket();
    await g.sendMessage();
    const inject = frames.find((f) => f.type === "inject")!;
    expect(inject).toMatchObject({ sessionId: "chat-a", message: "not now" });
    expect(input.value).toBe("");
    wsEvent("chat-a", { type: "inject_queued", injectId: inject.injectId });
    expect(press("ArrowUp")).toBe(true);
    expect(input.value).toBe("not now");
  });

  it("a message the app writes is sent, never recalled as the user's", async () => {
    const a = addChat("chat-a"); select(a);
    input.value = "I allowed example.com for web access. Retry the step that was blocked.";
    await g.sendMessage({ fromApp: true });
    const [frame] = chatFrames();
    wsEvent("chat-a", { type: "message_accepted", clientMessageId: frame.clientMessageId });
    expect(press("ArrowUp")).toBe(false);
  });
});

describe("over HTTP", () => {
  it("the stream's acknowledgment records the message and is not passed on as a stream event", async () => {
    page("chatWs = null;");
    const a = addChat("chat-h"); select(a);
    input.value = "via http";
    sseEvents = [{ type: "message_accepted", clientMessageId: "__ID__" }, { type: "stream", delta: "hi" }];
    // The id is minted inside sendMessage; answer with whatever was sent.
    const realFetch = g.fetch;
    g.fetch = async (url: string, init: { body: string }) => {
      const id = JSON.parse(init.body).clientMessageId;
      sseEvents = sseEvents.map((e) => (e.clientMessageId === "__ID__" ? { ...e, clientMessageId: id } : e));
      return realFetch(url, init);
    };
    try { await g.sendMessage(); } finally { g.fetch = realFetch; }
    expect(fetchBodies[0]).toMatchObject({ message: "via http", sessionId: "chat-h" });
    expect(dispatched.map((m) => (m.event as Ev).type)).toEqual(["stream"]);
    expect(input.value).toBe("");
    expect(press("ArrowUp")).toBe(true);
    expect(input.value).toBe("via http");
  });

  it("a stream that closes without it puts the message back", async () => {
    page("chatWs = null;");
    const a = addChat("chat-h2"); select(a);
    input.value = "lost on the way";
    sseEvents = [{ type: "error", message: "Your previous request is still running" }];
    await g.sendMessage();
    expect(input.value).toBe("lost on the way");
  });
});

describe("words the page wrote itself", () => {
  // `flag`: what the frame says; absent for what the user wrote.
  const sends: Array<[string, Record<string, unknown> | undefined, true | undefined]> = [
    ["typed", undefined, undefined],
    ["written by the page", { fromApp: true }, true],
    ["the user's own, sent by the page", { fromApp: true, ownerWords: true }, undefined],
  ];

  it.each(sends)("a chat frame says so only for the page's: %s", async (_name, opts, flag) => {
    select(addChat("chat-a"));
    input.value = "some words";
    await g.sendMessage(opts);
    expect(chatFrames()).toHaveLength(1);
    expect(chatFrames()[0].composedByApp).toBe(flag);
  });

  it.each(sends)("an inject frame says so only for the page's: %s", async (_name, opts, flag) => {
    select(addChat("chat-a"));
    streaming.add("chat-a");
    input.value = "some words";
    await g.sendMessage(opts);
    expect(frames.map((f) => f.type)).toEqual(["inject"]);
    expect(frames[0].composedByApp).toBe(flag);
  });

  it.each(sends)("the HTTP body and its retry say so only for the page's: %s", async (_name, opts, flag) => {
    page("chatWs = null;");
    select(addChat("chat-h"));
    input.value = "some words";
    const realFetch = g.fetch;
    const realTimeout = g.setTimeout;
    let tries = 0;
    g.fetch = async (url: string, init: { body: string }) => {
      if (++tries > 1) return realFetch(url, init);
      fetchBodies.push(JSON.parse(init.body));
      throw new Error("Failed to fetch");
    };
    g.setTimeout = (fn: () => void) => realTimeout(fn, 0);
    try { await g.sendMessage(opts); } finally { g.fetch = realFetch; g.setTimeout = realTimeout; }
    expect(fetchBodies.map((b) => b.composedByApp)).toEqual([flag, flag]);
  });

  it("the Apps box and Stay inline send the user's own words as theirs", async () => {
    for (const f of ["chat-uploads.js", "apps-build-entry.js", "chat-agent-feeds-actions.js"]) page(src(f));
    const box = document.createElement("input");
    box.id = "apps-chat-input";
    box.value = "a recipe book";
    document.body.appendChild(box);
    Object.assign(g, { updateAgentFeed: () => {}, removeAgentFeed: () => {}, apiPost: async () => ({ json: async () => ({ message: "what breed is it?" }) }) });
    try {
      g.sendAppsChatMessage();
      await expect.poll(() => chatFrames().length).toBe(1);
      await g.onAgentStayInline("op_1");
      await expect.poll(() => chatFrames().length).toBe(2);
    } finally { box.remove(); }
    expect(chatFrames().map((f) => f.message)).toEqual(["/greenfield a recipe book", "/discuss what breed is it?"]);
    for (const f of chatFrames()) expect(f).not.toHaveProperty("composedByApp");
  });
});

describe("the box", () => {
  it("has exactly one history handler on #msg-input, and a recalled /command opens no menu", async () => {
    const a = addChat("chat-s", ["/app-build my idea"]); select(a);
    await import("../public/js/chat-input-history/boot.js"); // a second import mounts nothing
    expect(press("ArrowUp")).toBe(true);
    expect(input.value).toBe("/app-build my idea");
    expect(W.laxSlashPopup.isOpen()).toBe(false);
    expect(press("ArrowUp")).toBe(false);
  });
});
