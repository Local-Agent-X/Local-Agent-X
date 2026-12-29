// A message sent while a compact holds its chat is reported as received, and a
// message sent twice under one id runs once: the real socket router, chat
// manager and turn entry, with only the model's run and the request scripted.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import type { ServerEvent } from "../../../types.js";

vi.mock("./slash-interceptors.js", () => ({ answeredOutsideTurn: async () => false, expandSlash: async (m: string) => m }));
const prepare = vi.hoisted(() => vi.fn());
vi.mock("./prepare-and-route.js", () => ({
  preparePerTurnRequest: prepare,
  emitContextStatus: async () => {},
  filterToolsForSession: (t: unknown) => t,
  applyDiscussPrefix: async (m: string) => m,
}));
vi.mock("../../../routing/index.js", () => ({ routeMessage: async () => ({ destination: "agent" }) }));
vi.mock("../../../threat/threat-engine.js", () => ({ ThreatEngine: class { checkOutput() { return null; } markUserConsentFlow() {} } }));
vi.mock("../../../threat/consent-store.js", () => ({ grantConsent: () => {}, getActiveConsent: () => null }));
vi.mock("../system-prompt-augmentations.js", () => ({ augmentSystemPrompt: async () => {} }));
vi.mock("../../../session/chat-title.js", async (original) => ({
  ...(await original<typeof import("../../../session/chat-title.js")>()), nameChatAtFirstMessage: () => {},
}));
const run = vi.hoisted(() => ({ messages: [] as string[], during: undefined as undefined | (() => Promise<void>) }));
vi.mock("./canonical-run.js", () => ({
  runCanonicalChat: async (input: { message: string; sentIds: object; session: { messages: object[] }; wrappedOnEvent: (e: ServerEvent) => void }) => {
    run.messages.push(input.message);
    await run.during?.();
    const row = { role: "user", content: input.message };
    recordMessageProvenance(row, { sentIds: input.sentIds });
    input.session.messages.push(row, { role: "assistant", content: "ok" });
    input.wrappedOnEvent({ type: "done", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } } as ServerEvent);
    return { doneEmitted: true };
  },
}));

import { _resetInjectQueues, drainInjects } from "../../../agent-loop/inject-queue.js";
import { parseChatFrame, parseSessionSnapshot } from "../../../broker-transport/vendor/chat.js";
import { setChatHandler } from "../../../chat-ws/chat-handler.js";
import { buildManager } from "../../../chat-ws/manager.js";
import { attachMessageRouter } from "../../../chat-ws/message-router.js";
import { TOLD_WAITING_AFTER_MS } from "../../../chat-ws/received-messages.js";
import { activeChats, clients } from "../../../chat-ws/state.js";
import { recordMessageProvenance } from "../../../memory/session-message-provenance.js";
import { clearChatHandlerPending, markChatHandlerPending, setSessionMessageReader } from "../../../ops/session-bridge.js";
import { holdTurnsDuring } from "../../../session/compaction-hold.js";
import { releaseTurn } from "../../../session/turn-lock.js";
import { followRepeatedMessage } from "../repeated-message.js";
import { runChatTurn } from "../run-chat-turn.js";

type Frame = { type: string; event?: ServerEvent; liveOpIds?: string[]; _replay?: boolean };
let n = 0;
let chat: string;
let session: { messages: object[] };
let turns: Promise<void>[];
let finishCompact: () => Promise<void>;

/** One device's socket. */
function device() {
  let read!: (data: Buffer) => Promise<void>;
  const sent: string[] = [];
  const ws = { readyState: 1, bufferedAmount: 0, send: (p: string) => { sent.push(p); }, on: (_: string, cb: typeof read) => { read = cb; } } as unknown as WebSocket;
  const subscriptions = new Set<string>();
  clients.set(ws, subscriptions);
  attachMessageRouter({ ws, subscriptions });
  const frames = () => sent.map((p) => JSON.parse(p) as Frame);
  return {
    send: (frame: object) => read(Buffer.from(JSON.stringify({ sessionId: chat, ...frame }))),
    frames,
    events: (type: string) => frames().filter((f) => f.event?.type === type).map((f) => f.event),
    /** Its last snapshot, as the phone reads it. */
    snapshot: () => parseSessionSnapshot(frames().filter((f) => f.type === "session_snapshot").at(-1), chat),
  };
}

function compactRuns(): void {
  let end!: () => void;
  const held = holdTurnsDuring(chat, () => new Promise<void>((r) => { end = r; }));
  finishCompact = async () => { end(); await held; };
}
const settled = async () => { await Promise.all(turns); await new Promise((r) => setTimeout(r, 0)); };

beforeEach(() => {
  chat = `chat-held-${++n}`;
  session = { messages: [] };
  turns = [];
  run.messages = [];
  run.during = undefined;
  prepare.mockReset().mockImplementation(async () => ({ apiKey: "k", provider: "xai", model: "grok-4.7", tools: [], images: [], cleanHistory: [] }));
  const chatWs = buildManager();
  const ctx = {
    chatWs, dataDir: "unused", flushSession: async () => {}, getOrCreateSession: () => session, saveSession: async () => {}, broadcastAll: () => 0,
    setActiveOnEvent: () => {}, setActiveRuntime: () => {}, setActiveBrowserSessionId: () => {}, sessionStore: { load: () => session },
  } as never;
  setSessionMessageReader(() => session.messages as never);
  // As lifecycle.ts wires it.
  setChatHandler((sessionId, message, attachments, meta) => {
    markChatHandlerPending(sessionId);
    const turn = runChatTurn({ sessionId, message, attachments: attachments as never, ctx, requestRole: "operator", sseSink: null, ...meta, projectId: undefined } as never)
      .finally(() => clearChatHandlerPending(sessionId));
    turns.push(turn);
    return turn;
  });
});
afterEach(() => { vi.useRealTimers(); clients.clear(); activeChats.clear(); _resetInjectQueues(); releaseTurn(chat); });

describe("a message sent while a compact holds the chat", () => {
  it("is told of to the open clients, and to one that connects meanwhile, as here and waiting", async () => {
    compactRuns();
    const [phone, tab] = [device(), device()];
    await tab.send({ type: "subscribe" });
    await phone.send({ type: "chat", message: "and the roses?", clientMessageId: "m-1", attachments: [] });
    const here = { type: "user_message", text: "and the roses?", clientMessageId: "m-1" };
    await vi.waitFor(() => expect(tab.events("user_message")).toEqual([here]));

    const again = device();
    await again.send({ type: "subscribe" });
    expect(again.events("user_message")).toEqual([here]);
    expect(parseChatFrame({ type: "event", sessionId: chat, event: again.events("user_message")[0] }, chat)?.event).toEqual(here);
    expect(again.snapshot()?.liveOpIds).toEqual(["m-1"]);
    // Told of before the snapshot, which says whether what was told still runs.
    expect(again.frames().map((f) => f.event?.type ?? f.type)).toEqual(["user_message", "session_snapshot"]);
    expect(run.messages).toEqual([]);

    await finishCompact();
    await settled();
    expect(run.messages).toEqual(["and the roses?"]);
    expect(phone.events("message_accepted")).toHaveLength(1);
    const after = device();
    await after.send({ type: "subscribe" });
    expect(after.snapshot()?.liveOpIds).toEqual([]);
  });

  it("sent as an inject is told of by the event that takes one", async () => {
    compactRuns();
    await device().send({ type: "inject", message: "and the roses?", injectId: "i-1" });
    const again = device();
    await again.send({ type: "subscribe" });
    expect(again.events("inject_consumed")).toEqual([{ type: "inject_consumed", injectId: "i-1", message: "and the roses?" }]);
    expect(again.snapshot()?.liveOpIds).toEqual(["i-1"]);
    await finishCompact();
    await settled();
  });

  it("is stopped by a Stop, however long the compact takes", async () => {
    vi.useFakeTimers();
    compactRuns();
    const phone = device();
    await phone.send({ type: "chat", message: "never mind", clientMessageId: "m-1" });
    await phone.send({ type: "stop" });
    await vi.advanceTimersByTimeAsync(45_000);
    let aborted: boolean | undefined;
    run.during = async () => { aborted = activeChats.get(chat)?.done; };
    await finishCompact();
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all(turns);
    expect(aborted).toBe(true);
  });
});

describe("a message whose turn takes long to start", () => {
  it("is told of once it does, as when the turn itself shortens the chat first", async () => {
    let ready!: () => void;
    const made = new Promise<void>((r) => { ready = r; });
    prepare.mockImplementation(async () => { await made; return { apiKey: "k", provider: "xai", model: "grok-4.7", tools: [], images: [], cleanHistory: [] }; });
    const phone = device();
    await phone.send({ type: "chat", message: "hi", clientMessageId: "m-1" });
    expect(phone.events("user_message")).toEqual([]);
    await new Promise((r) => setTimeout(r, TOLD_WAITING_AFTER_MS + 200));
    expect(phone.events("user_message")).toEqual([{ type: "user_message", text: "hi", clientMessageId: "m-1" }]);
    ready();
    await settled();
  });

  it("is told of only by its turn when that starts at once", async () => {
    const phone = device();
    await phone.send({ type: "chat", message: "hi", clientMessageId: "m-1" });
    await settled();
    expect(phone.events("user_message")).toHaveLength(1);
  });
});

describe("a message sent again under the same id", () => {
  const message = { type: "chat", message: "book the table", clientMessageId: "m-1" };

  it("runs once: while a compact holds it, while it runs, and after it is saved", async () => {
    compactRuns();
    const phone = device();
    await phone.send(message);
    const second = device();
    await second.send(message);
    expect(second.events("user_message")).toEqual([{ type: "user_message", text: "book the table", clientMessageId: "m-1" }]);
    run.during = async () => {
      const third = device();
      await third.send(message);
      expect(third.events("message_accepted")).toEqual([{ type: "message_accepted", clientMessageId: "m-1" }]);
      expect(drainInjects(chat)).toEqual([]);
    };
    await finishCompact();
    await settled();
    const last = device();
    await last.send(message);
    await settled();
    expect(last.events("message_accepted")).toHaveLength(1);
    expect(run.messages).toEqual(["book the table"]);
  });

  it("queues once when it was typed into a running turn, and once it was taken in is not queued again", async () => {
    const typed = { type: "inject", message: "and a window seat", injectId: "i-1", attachments: [{ name: "a.png", url: "/uploads/a.png", isImage: true }] };
    run.during = async () => {
      const phone = device();
      await phone.send(typed);
      await phone.send({ ...typed });
      expect(phone.events("inject_queued")).toHaveLength(1); // to itself: it does not watch the chat
      expect(drainInjects(chat)).toHaveLength(1);
      await phone.send(typed);
      expect(phone.events("inject_consumed")).toEqual([{ type: "inject_consumed", injectId: "i-1" }]);
      expect(drainInjects(chat)).toEqual([]);
    };
    await device().send(message);
    await settled();
    expect(run.messages).toEqual(["book the table"]);
  });

  it("runs when the first was refused, or was taken back", async () => {
    prepare.mockImplementationOnce(async () => { throw new Error("no such model"); });
    const phone = device();
    await phone.send(message);
    await settled();
    expect(run.messages).toEqual([]);
    await phone.send(message);
    await settled();
    expect(run.messages).toEqual(["book the table"]);
    session.messages = [];
    await phone.send(message);
    await settled();
    expect(run.messages).toHaveLength(2);
  });

  it("runs both messages when they have no id", async () => {
    const phone = device();
    await phone.send({ type: "chat", message: "one" });
    await settled();
    await phone.send({ type: "chat", message: "one" });
    await settled();
    expect(run.messages).toEqual(["one", "one"]);
  });

  it("posted again, follows the turn that runs to its end", async () => {
    const got: ServerEvent[] = [];
    let following: Promise<void> | undefined;
    run.during = async () => {
      const running = activeChats.get(chat)!;
      Object.assign(running, { streamText: "The table", sawStream: true });
      following = followRepeatedMessage(chat, "m-1", (e) => got.push(e), new Promise(() => {}));
    };
    await device().send(message);
    await settled();
    await following;
    expect(got.map((e) => e.type)).toEqual(["message_accepted", "stream", "done"]);
    expect(got[1]).toEqual({ type: "stream", replace: true, text: "The table" });
    const late: ServerEvent[] = [];
    await followRepeatedMessage(chat, "m-1", (e) => late.push(e), new Promise(() => {}));
    expect(late).toEqual([{ type: "message_accepted", clientMessageId: "m-1" }]);
  });
});
