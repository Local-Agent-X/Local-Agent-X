// @vitest-environment happy-dom
/// <reference lib="dom" />
/**
 * A message whose words the page wrote says so (`composedByApp`) every time it
 * goes out, and one the user typed never does: Regenerate, the Retry button of
 * a failed HTTP send, and Settings' "Start server". The real page scripts over
 * a recording socket and fetch; what is asserted is what leaves for the server.
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInThisContext } from "node:vm";

// As page scripts: their top-level `let`s and functions are shared, as on the page.
const page = (code: string) => runInThisContext(code);
const load = (f: string) => page(readFileSync(join(import.meta.dirname, "../public/js", f), "utf8"));

type Body = Record<string, unknown>;
const g = globalThis as unknown as Record<string, any>;
const W = window as unknown as Record<string, any>;

const WORDS = "I saved KEY in the secrets vault. Go ahead.";

let sent: Body[];
let posts: Array<[string, Body]>;
let failing: boolean;
let streaming: boolean;
let bubble: HTMLElement;
let input: HTMLTextAreaElement;

const rows = () => page("activeChat.messages") as Array<Record<string, unknown>>;
const settled = () => new Promise((r) => setTimeout(r, 0));

/** `opts`: what the page's callers pass sendMessage; `flag`: what every send says. */
const kinds: Array<[string, Body | undefined, true | undefined]> = [
  ["typed by the user", undefined, undefined],
  ["written by the page", { fromApp: true }, true],
  ["the user's own words, sent by the page", { fromApp: true, ownerWords: true }, undefined],
];

async function send(text: string, opts?: Body) {
  input.value = text;
  await g.sendMessage(opts);
}

beforeAll(async () => {
  document.body.innerHTML = '<textarea id="msg-input"></textarea><div id="messages"></div><button id="send-btn"></button><button id="stop-btn"></button><div id="upload-previews"></div>';
  input = document.getElementById("msg-input") as HTMLTextAreaElement;
  bubble = document.createElement("div");
  page("let activeChat = null; let chats = []; let pendingUploads = []; let userScrolledUp = false; let chatWs = null; let ttsSentenceBuffer = ''; const API = ''; const AUTH_TOKEN = 't';");
  Object.assign(g, {
    saveChats: () => {}, renderSidebar: () => {}, stopSpeaking: () => {}, detectMood: () => {}, updateContextBar: () => {}, flushTTS: () => {},
    renderMessages: () => {}, finalizeLiveMessageInPlace: () => true, broadcastChatUserMessage: () => {}, thinkingHTML: () => "",
    esc: (s: string) => s, _findStreamingBodyEl: () => bubble,
    addMessageEl: () => { const el = document.createElement("div"); el.innerHTML = '<div class="msg-body"></div>'; return el; },
    apiPost: async (url: string, body: Body) => { posts.push([url, body]); return { ok: true }; },
    fetch: async (_url: string, init: { body: string }) => {
      sent.push(JSON.parse(init.body));
      if (failing) throw new Error("the stream broke");
      return { body: { getReader: () => ({ read: async () => ({ done: true, value: undefined }) }) } };
    },
    ChatStreamStore: {
      isStreaming: () => streaming, startTurn: () => {}, endTurn: () => {}, get: () => null, bumpActivity: () => {},
      isSupersededFrame: () => false, setSidebarActive: () => {}, promoteLiveToMessages: () => null,
      addInject: () => false,
      subscribe: () => () => {}, subscribeAll: () => () => {},
    },
  });
  for (const f of ["chat-uploads.js", "chat-message-echo.js", "chat-ws-handler.js", "chat-send-ws.js", "chat-send-http.js", "chat-send.js", "chat-retract-actions.js", "settings-anthropic.js"]) load(f);
  await import("../public/js/chat-input-history/boot.js");
});

beforeEach(() => {
  sent = []; posts = []; failing = false; streaming = false;
  bubble.innerHTML = "";
  g.__ws = { readyState: 1, send: (s: string) => { sent.push(JSON.parse(s)); } };
  page("chatWs = globalThis.__ws;");
  W.chatWsLastPong = Date.now();
  page("chats.length = 0; chats.push({ id: 'c1', title: 'c1', messages: [] }); activeChat = chats[0];");
  W.laxComposer.syncScope();
  input.value = "";
  W.__uploadContexts.main.setState([]);
});

describe("Regenerate", () => {
  it.each(kinds)("says the same as the first send, each time: %s", async (_name, opts, flag) => {
    await send(WORDS, opts);
    for (let i = 0; i < 2; i++) {
      rows().push({ role: "assistant", content: "wrong" });
      await W.regenerateLastTurn();
      await settled();
    }
    expect(sent.map((f) => f.message)).toEqual([WORDS, WORDS, WORDS]);
    expect(sent.map((f) => f.composedByApp)).toEqual([flag, flag, flag]);
  });

  it.each(kinds)("with a file, too: %s", async (_name, opts, flag) => {
    W.__uploadContexts.main.setState([{ name: "cat.png", size: 1, type: "image/png", isImage: true, url: "/uploads/cat.png" }]);
    await send(WORDS, opts);
    rows().push({ role: "assistant", content: "wrong" });
    await W.regenerateLastTurn();
    await settled();
    expect(sent).toHaveLength(2);
    expect(sent[1].attachments).toHaveLength(1);
    expect(sent[1].composedByApp).toBe(flag);
  });

  it.each(kinds)("of a message sent as the turn before it ended: %s", async (_name, opts, flag) => {
    streaming = true;
    await send(WORDS, opts);
    streaming = false;
    rows().push({ role: "assistant", content: "wrong" });
    await W.regenerateLastTurn();
    await settled();
    expect(sent.map((f) => f.type)).toEqual(["inject", "chat"]);
    expect(sent.map((f) => f.composedByApp)).toEqual([flag, flag]);
  });
});

describe("Edit & resend", () => {
  it("what the user sends from the box is theirs", async () => {
    await send(WORDS, { fromApp: true });
    rows().push({ role: "assistant", content: "wrong" });
    await W.editResendLastTurn();
    expect(input.value).toBe(WORDS);
    await send(`${WORDS} And I'm allergic to peanuts.`);
    expect(sent.map((f) => f.composedByApp)).toEqual([true, undefined]);
  });
});

describe("Retry after a failed HTTP send", () => {
  beforeEach(() => { page("chatWs = null;"); });

  it.each(kinds)("says the same as the first send: %s", async (_name, opts, flag) => {
    failing = true;
    await send(WORDS, opts);
    failing = false;
    bubble.querySelector("button")!.click();
    await settled();
    expect(sent.map((f) => f.message)).toEqual([WORDS, WORDS]);
    expect(sent.map((f) => f.composedByApp)).toEqual([flag, flag]);
  });

  it("a typed message is still the user's when the page wrote the one before it", async () => {
    await send(WORDS, { fromApp: true });
    rows().push({ role: "assistant", content: "ok" });
    failing = true;
    await send("I'm allergic to peanuts");
    failing = false;
    bubble.querySelector("button")!.click();
    await settled();
    expect(sent.map((f) => f.composedByApp)).toEqual([true, undefined, undefined]);
  });
});

describe("Settings' Start server", () => {
  it.each(["image", "video"])("says the page wrote its message: %s", async (type) => {
    const realTimeout = g.setTimeout;
    g.setTimeout = () => 0;
    try { await g.startServer(type); } finally { g.setTimeout = realTimeout; }
    expect(posts).toEqual([["/api/chat", expect.objectContaining({ sessionId: "settings-autostart", composedByApp: true })]]);
    expect(posts[0][1].message).toContain(`start the ${type} server`);
  });
});
