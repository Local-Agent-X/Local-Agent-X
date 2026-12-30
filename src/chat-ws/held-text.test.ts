// The words of a reply are held for up to 30 ms (held-text.ts). Whatever else is
// sent about the chat meanwhile goes out after them, whoever sends it.
import { EventEmitter } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { PhoneProjectionBridge } from "../broker-transport/phone-projection.js";
import type { ServerEvent } from "../types.js";
import { broadcastAll, broadcastToSession, terminateChat } from "./broadcast.js";
import { sendFrame, type GlobalFrame } from "./frames.js";
import { buildManager } from "./manager.js";
import { attachMessageRouter } from "./message-router.js";
import { sendProcessRelayDelivery } from "./process-relay-delivery.js";
import { subscribeSessionEvents } from "./session-event-observers.js";
import { activeChats, clients } from "./state.js";

const CHAT = "chat-held";
type Frame = { type: string; event?: Record<string, unknown> };
const says = (delta: string): ServerEvent => ({ type: "stream", delta });
const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

function socket(follows = true) {
  const frames: Frame[] = [];
  const subscriptions = new Set(follows ? [CHAT] : []);
  const ws = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, send: (s: string) => { frames.push(JSON.parse(s)); } }) as unknown as WebSocket;
  clients.set(ws, subscriptions);
  /** The words, and the types of all else but the list of running chats. */
  const told = () => frames.filter((f) => f.type !== "active_chats").map((f) => (f.event?.type === "stream" ? String(f.event.delta ?? "wiped") : String(f.event?.type ?? f.type)));
  return { ws, subscriptions, frames, told };
}

beforeEach(() => { vi.useFakeTimers(); activeChats.clear(); clients.clear(); });
afterEach(() => { vi.useRealTimers(); });

describe("the words said before a mark go out before it", () => {
  const marks: Record<string, ServerEvent> = {
    inject_consumed: { type: "inject_consumed", injectId: "i1", message: "BANANA" },
    send_now_result: { type: "send_now_result", injectId: "i1", state: "interrupting" } as ServerEvent,
    tool_start: { type: "tool_start", toolName: "read", args: {} },
    tool_end: { type: "tool_end", toolName: "read", result: "ok", allowed: true },
    stopped: { type: "stopped", reason: "enough" },
    error: { type: "error", message: "no" },
    done: { type: "done", usage },
    user_message: { type: "user_message", text: "next" },
  };
  it.each(Object.keys(marks))("%s, sent straight to the chat's clients", (type) => {
    const { onEvent } = buildManager().startChat(CHAT);
    const { told } = socket();
    onEvent(says("Alph"));
    onEvent(says("a"));
    broadcastToSession(CHAT, marks[type]);
    expect(told()).toEqual(["Alpha", type]);
    vi.advanceTimersByTime(60);
    expect(told()).toEqual(["Alpha", type]);
  });

  it.each(Object.keys(marks))("%s, sent on the turn's own channel", (type) => {
    const { onEvent } = buildManager().startChat(CHAT);
    const { told } = socket();
    onEvent(says("Alpha"));
    onEvent(marks[type]);
    expect(told()).toEqual(["Alpha", type]);
  });

  it("a Stop, and a turn that fails", () => {
    const { onEvent } = buildManager().startChat(CHAT);
    const { told } = socket();
    onEvent(says("Alpha"));
    terminateChat(CHAT, { abort: false, errorMessage: "stopped" });
    vi.advanceTimersByTime(60);
    expect(told()).toEqual(["Alpha", "error", "done"]);
  });

  it("the next turn, when it takes the chat over", () => {
    const manager = buildManager();
    const old = manager.startChat(CHAT);
    const { told } = socket();
    old.onEvent(says("Alpha"));
    manager.startChat(CHAT).onEvent({ type: "user_message", text: "BANANA" });
    expect(told()).toEqual(["Alpha", "user_message"]);
  });

  const others: Record<string, (ws: WebSocket) => void> = {
    "a new row in the chat, told to every tab": () => { broadcastAll({ type: "history_changed", sessionId: CHAT }); },
    "a frame for one socket": (ws) => sendFrame(ws, { type: "history_changed", sessionId: CHAT }),
    "a worker's events": () => { sendProcessRelayDelivery({ type: "process_relay_delivery", scope: "session", sessionId: CHAT, events: [], eventIds: [] } as unknown as GlobalFrame as never); },
  };
  it.each(Object.keys(others))("%s", (what) => {
    const { onEvent } = buildManager().startChat(CHAT);
    const { ws, told } = socket();
    onEvent(says("Alpha"));
    others[what](ws);
    expect(told()).toEqual(["Alpha", what.startsWith("a worker") ? "process_relay_delivery" : "history_changed"]);
  });

  it("holds the words of one chat only, and no longer than before", () => {
    const { onEvent } = buildManager().startChat(CHAT);
    const { told } = socket();
    onEvent(says("Alpha"));
    broadcastToSession("another-chat", marks.done);
    expect(told()).toEqual([]);
    vi.advanceTimersByTime(20);
    onEvent(says("!"));
    vi.advanceTimersByTime(10);
    expect(told()).toEqual(["Alpha!"]);
  });

  it("every way to the chat's clients is one of these", () => {
    const src = fileURLToPath(new URL("..", import.meta.url));
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
    const ways = files(src).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && /\bserializeFrame\(/.test(readFileSync(f, "utf8")));
    expect(ways.map((f) => relative(src, f).split(sep).join("/")).sort()).toEqual(["chat-ws/broadcast.ts", "chat-ws/frames.ts", "chat-ws/process-relay-delivery.ts"]);
  });
});

describe("whoever begins to follow a chat is given each word once", () => {
  it("a socket that subscribes, while those already there get the words as they were", () => {
    const { onEvent } = buildManager().startChat(CHAT);
    const first = socket();
    onEvent(says("Alpha"));
    const late = socket(false);
    attachMessageRouter({ ws: late.ws as never, subscriptions: late.subscriptions, screen: null });
    late.ws.emit("message", Buffer.from(JSON.stringify({ type: "subscribe", sessionId: CHAT })));
    onEvent(says("Beta"));
    vi.advanceTimersByTime(60);
    expect(first.told()).toEqual(["Alpha", "Beta"]);
    expect(late.told().filter((t) => t !== "session_snapshot")).toEqual(["wiped", "Alpha", "Beta"]);
    // What came live is past the place the replay ended at.
    const seqs = late.frames.filter((f) => f.event?.type === "stream").map((f) => f.event!.seq);
    expect(seqs).toEqual([1, undefined, 2]);
  });

  // A phone that relinks keeps what it drew; each frame is applied by the shared
  // rules: a wipe, words in place, and live words at or before the wipe's place dropped.
  it.each(["on a new socket", "on the socket it has"])("several clients, one linking again %s at every point of a reply", (how) => {
    const words = Array.from({ length: 12 }, (_, i) => `w${i} `);
    for (let at = 0; at <= words.length; at++) {
      for (const wait of [0, 7, 29, 30]) {
        activeChats.clear(); clients.clear();
        const client = () => ({ text: "", seq: -1, live: "", link: null as WebSocket | null });
        const phone = client(), others = [client(), client()];
        const link = (c: ReturnType<typeof client>) => {
          const s = socket(false);
          (s.ws as unknown as { send: (p: string) => void }).send = (p) => {
            const e = (JSON.parse(p) as Frame).event;
            if (c.link !== s.ws || e?.type !== "stream") return;
            if (typeof e.seq === "number") { if (e.seq <= c.seq && !e.replace) return; c.seq = e.seq; }
            if (e.replace) c.text = String(e.text); else c.text += e.delta;
            c.live += e.replace ? "[wipe]" : String(e.delta);
          };
          if (c.link) clients.delete(c.link);
          c.link = s.ws;
          attachMessageRouter({ ws: s.ws as never, subscriptions: s.subscriptions, screen: null });
        };
        const subscribe = (c: ReturnType<typeof client>) => { c.link!.emit("message", Buffer.from(JSON.stringify({ type: "subscribe", sessionId: CHAT }))); };
        const { onEvent } = buildManager().startChat(CHAT);
        for (const c of [phone, ...others]) { link(c); subscribe(c); }
        words.forEach((w, i) => {
          if (i === at) { if (how === "on a new socket") link(phone); subscribe(phone); }
          onEvent(says(w));
          vi.advanceTimersByTime(wait);
        });
        if (at === words.length) { if (how === "on a new socket") link(phone); subscribe(phone); }
        onEvent({ type: "done", usage });
        vi.advanceTimersByTime(60);
        expect(phone.text, `linked again before word ${at}, ${wait} ms a word`).toBe(words.join(""));
        // The others are sent every word once and nothing of the replay.
        for (const c of others) expect(c.live).toBe(words.join(""));
      }
    }
  });

  it("a listener on the chat's events", () => {
    const { onEvent } = buildManager().startChat(CHAT);
    onEvent(says("Alpha"));
    const heard: ServerEvent[] = [];
    const stop = subscribeSessionEvents(CHAT, (e) => heard.push(e));
    onEvent(says("Beta"));
    vi.advanceTimersByTime(60);
    stop();
    expect(heard.map((e) => (e as { delta: string }).delta)).toEqual(["Beta"]);
  });

  it("the phone's projection", () => {
    const { onEvent } = buildManager().startChat(CHAT);
    onEvent(says("Alpha"));
    const sent: Array<{ items?: unknown[]; item?: unknown }> = [];
    let hear = (_: string) => {};
    const bridge = new PhoneProjectionBridge({ pairedPhoneId: "p1" });
    bridge.attach({ send: (t: string) => sent.push(JSON.parse(t)), onMessage: (h: (t: string) => void) => { hear = h; }, onClose: () => {} } as never);
    hear(JSON.stringify({ type: "phone_projection_subscribe", deviceId: "p1", sessionId: CHAT }));
    onEvent(says("Beta"));
    vi.advanceTimersByTime(60);
    bridge.close();
    const output = sent.flatMap((f) => f.items ?? [f.item]).filter((i) => (i as { kind?: string })?.kind === "output");
    expect(output).toEqual([{ kind: "output", text: "Alpha", replace: true }, { kind: "output", text: "Beta", replace: false }]);
  });
});
