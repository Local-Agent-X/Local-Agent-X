// @vitest-environment happy-dom
/// <reference lib="dom" />
//
// The "task complete" notification is for a turn that ran ten seconds or more
// while the owner looked elsewhere. Its check read a start time nothing wrote,
// so every reply, however short, raised one. The start is the stream store's,
// which also knows the turns this page did not send.
//
// Drives the REAL page scripts, sharing their top-level names as on the page:
// chat-send.js, chat-send-ws.js and chat-send-http.js (start and finish), the
// stream store, the event dispatcher (a turn this page did not start) and
// shortcuts.js.
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { runInThisContext } from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const page = (code: string) => runInThisContext(code);
const load = (file: string) => page(readFileSync(join(here, "../public/js", file), "utf8"));
const g = globalThis as unknown as Record<string, any>;
const W = window as unknown as Record<string, any>;

let shown: Array<{ title: string; body: string }>;
let focused: boolean;
let permission: string;
let opCount = 0;
let chatCount = 0;

class FakeNotification {
  static get permission() { return permission; }
  static requestPermission() { return Promise.resolve(permission); }
  onclick: (() => void) | null = null;
  constructor(title: string, opts: { body: string }) { shown.push({ title, body: opts.body }); }
  close() {}
}

function openChat(title: string): string {
  const id = `chat-${++chatCount}`;
  g.__chat = { id, title, messages: [{ role: "user", content: "earlier" }] };
  page("chats.push(globalThis.__chat); activeChat = globalThis.__chat;");
  return id;
}
async function send(text = "do it") {
  (document.getElementById("msg-input") as HTMLTextAreaElement).value = text;
  await g.sendMessage();
}
const event = (sessionId: string, ev: Record<string, unknown>) => g.dispatchChatStreamEvent({ sessionId, event: ev });
function reply(sessionId: string) {
  event(sessionId, { type: "stream", delta: "Here you go." });
  event(sessionId, { type: "done" });
}
/** The server's word that a turn began, as it is sent live and replayed to a page that subscribes. */
const serverStarts = (sessionId: string, startedAt = Date.now()) =>
  event(sessionId, { type: "chat_op_started", opId: `op-${++opCount}`, startedAt });
/** What a reload leaves of the stream state: nothing. */
function freshStore() {
  for (const file of [
    "agentxos-timeline.js", "chat-stream-blocks.js", "chat-stream-reducer.js", "chat-stream-admit.js",
    "chat-stream-store.js", "chat-stream-finalize.js", "chat-stream-store-approvals.js",
  ]) load(file);
  g.ChatStreamStore = W.ChatStreamStore;
}
const pass = (seconds: number) => vi.advanceTimersByTime(seconds * 1000);
/** The page's own permission step, run as at load. */
const askPermission = () => document.dispatchEvent(new Event("DOMContentLoaded"));

beforeAll(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '<textarea id="msg-input"></textarea><div id="messages"></div><button id="send-btn"></button><button id="stop-btn"></button>';
  page("let activeChat = null; let chats = []; let pendingUploads = []; let userScrolledUp = false; let ttsSentenceBuffer = '';");
  g.WebSocket = { OPEN: 1 };
  g.chatWs = { readyState: 1, send: () => {} };
  for (const name of [
    "renderUploadPreviews", "saveChats", "renderSidebar", "stopSpeaking", "detectMood", "updateContextBar",
    "flushTTS", "feedTTS", "renderMessages", "rerenderLiveMessage", "broadcastChatUserMessage",
  ]) g[name] = () => {};
  g.finalizeLiveMessageInPlace = () => true;
  g.thinkingHTML = () => "";
  g.addMessageEl = () => { const el = document.createElement("div"); el.innerHTML = '<div class="msg-body"></div>'; return el; };
  g.Notification = W.Notification = FakeNotification;
  document.hasFocus = () => focused;
  page("const API = ''; const AUTH_TOKEN = 't';");
  freshStore();
  for (const file of ["chat-ws-handler-chat-events.js", "chat-send-ws.js", "chat-send-http.js", "chat-send.js", "shortcuts.js"]) load(file);
});

beforeEach(() => {
  shown = [];
  focused = false;
  permission = "granted";
  delete W.desktop;
  W.chatWsLastPong = Date.now();
  askPermission();
});

afterAll(() => { vi.useRealTimers(); });

describe("the task-complete notification", () => {
  it("stays quiet for a turn that took two seconds", async () => {
    const id = openChat("Quick");
    await send(); pass(2); reply(id);
    expect(shown).toEqual([]);
  });

  it("is shown once for a turn that took twelve seconds", async () => {
    const id = openChat("Slow");
    await send(); pass(12); reply(id);
    expect(shown).toEqual([{ title: "Agent X — Task Complete", body: "Slow" }]);
  });

  it("stays quiet when no start was ever recorded", () => {
    W.notifyTaskComplete("Unknown", openChat("Unknown"));
    expect(shown).toEqual([]);
  });

  it("is shown for the long turn only, when a short one follows it", async () => {
    const id = openChat("Both");
    await send(); pass(12); reply(id);
    await send(); pass(2); reply(id);
    expect(shown).toHaveLength(1);
  });

  it("does not time a turn this page did not start by the one before it", async () => {
    const id = openChat("Follow-up");
    focused = true;
    await send(); pass(12); reply(id);
    focused = false;
    // The server starts the next turn itself (a message queued mid-turn, or one sent from the phone).
    serverStarts(id);
    pass(2); reply(id);
    expect(shown).toEqual([]);
  });

  it("is shown for a long turn the page was reloaded in the middle of", async () => {
    const id = openChat("Reloaded");
    const sentAt = Date.now();
    await send(); pass(600);
    freshStore();
    serverStarts(id, sentAt); // replayed to the new page
    pass(2); reply(id);
    expect(shown.map((n) => n.body)).toEqual(["Reloaded"]);
  });

  it("is shown for a long turn sent from another device", () => {
    const id = openChat("From the phone");
    serverStarts(id); pass(600); reply(id);
    expect(shown.map((n) => n.body)).toEqual(["From the phone"]);
  });

  it("does not time a turn by an earlier one that ended with nothing to show", async () => {
    const id = openChat("Empty first");
    await send(); pass(12);
    event(id, { type: "done" });
    serverStarts(id); pass(2); reply(id);
    expect(shown).toEqual([]);
  });

  it("times a turn sent over HTTP the same way", async () => {
    openChat("Over HTTP");
    W.chatWsLastPong = 0; // no pong yet: the send falls back to HTTP
    const overHttp = async (seconds: number) => {
      const body = new TextEncoder().encode(`data: ${JSON.stringify({ type: "stream", delta: "Here you go." })}\n`);
      const reads = [{ done: false, value: body }, { done: true, value: undefined }];
      g.fetch = async () => ({ body: { getReader: () => ({ read: async () => { if (reads.length === 2) pass(seconds); return reads.shift(); } }) } });
      await send();
    };
    await overHttp(2);
    expect(shown).toEqual([]);
    await overHttp(12);
    expect(shown.map((n) => n.body)).toEqual(["Over HTTP"]);
  });

  it("times each of two chats running at once by its own start", async () => {
    const slow = openChat("Slow one");
    await send(); pass(9);
    const quick = openChat("Quick one");
    await send(); pass(3);
    reply(slow); // 12 s, and off screen
    reply(quick); // 3 s
    expect(shown.map((n) => n.body)).toEqual(["Slow one"]);
  });

  it("is shown for both of two long turns that overlap", async () => {
    const first = openChat("First");
    await send(); pass(1);
    const second = openChat("Second");
    await send(); pass(12);
    reply(first); reply(second);
    expect(shown.map((n) => n.body)).toEqual(["First", "Second"]);
  });

  it("stays quiet while the window has focus", async () => {
    focused = true;
    const id = openChat("Watching");
    await send(); pass(12); reply(id);
    expect(shown).toEqual([]);
  });

  it("goes through the desktop app when there is one, for long turns only", async () => {
    const toast = vi.fn();
    W.desktop = { showNotification: toast };
    const id = openChat("Desktop");
    await send(); pass(2); reply(id);
    expect(toast).not.toHaveBeenCalled();
    await send(); pass(12); reply(id);
    expect(toast.mock.calls).toEqual([["Agent X — Task Complete", "Desktop", id]]);
    expect(shown).toEqual([]);
  });

  it("stays quiet in a browser that was not given permission", async () => {
    page("notificationsEnabled = false;");
    permission = "denied";
    askPermission();
    const id = openChat("Denied");
    await send(); pass(12); reply(id);
    expect(shown).toEqual([]);
  });
});
