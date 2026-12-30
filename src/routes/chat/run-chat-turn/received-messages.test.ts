// A message sent while a compact holds its chat is reported as received, and a
// message sent twice under one id runs once: the real socket router, chat
// manager and turn entry, with only the model's run and the request scripted.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import type { ServerEvent } from "../../../types.js";

const approvals = vi.hoisted(() => ({ given: 0 }));
// A command's own work is scripted; which message is one, and how it is answered, is not.
vi.mock("../../../threat/canaries.js", async (original) => ({ ...await original<typeof import("../../../threat/canaries.js")>(), recoverSessionBreach: () => false }));
vi.mock("../../../chat-ws/app-message.js", async (original) => ({ ...await original<typeof import("../../../chat-ws/app-message.js")>(), isUserChat: () => false }));
const prepare = vi.hoisted(() => vi.fn());
vi.mock("./prepare-and-route.js", () => ({
  preparePerTurnRequest: prepare,
  emitContextStatus: async () => {},
  filterToolsForSession: (t: unknown) => t,
  applyDiscussPrefix: async (m: string) => m,
}));
vi.mock("../../../routing/index.js", () => ({ routeMessage: async () => ({ destination: "agent" }) }));
vi.mock("../../../threat/threat-engine.js", () => ({ ThreatEngine: class { checkOutput() { return null; } markUserConsentFlow() {} } }));
vi.mock("../../../threat/consent-store.js", () => ({ grantConsent: () => { approvals.given++; }, getActiveConsent: () => null, getLastBlockedFingerprint: () => null }));
vi.mock("../system-prompt-augmentations.js", () => ({ augmentSystemPrompt: async () => {} }));
vi.mock("../../../session/chat-title.js", async (original) => ({
  ...(await original<typeof import("../../../session/chat-title.js")>()), nameChatAtFirstMessage: () => {},
}));
const run = vi.hoisted(() => ({ messages: [] as string[], during: undefined as undefined | (() => Promise<void>), failed: undefined as unknown }));
vi.mock("./canonical-run.js", () => ({
  runCanonicalChat: async (input: { message: string; sentIds: object; session: { messages: object[] }; wrappedOnEvent: (e: ServerEvent) => void }) => {
    run.messages.push(input.message);
    // A turn swallows what is thrown in it: a failed check there fails the test after.
    try { await run.during?.(); } catch (e) { run.failed = e; }
    const row = { role: "user", content: input.message };
    recordMessageProvenance(row, { sentIds: input.sentIds });
    input.session.messages.push(row, { role: "assistant", content: "ok" });
    input.wrappedOnEvent({ type: "done", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } } as ServerEvent);
    return { doneEmitted: true };
  },
  // What a message stopped before its turn ran is saved with.
  persistTurnState: async (input: { message: string; sentIds: object; interrupted?: boolean; session: { messages: object[] } }) => {
    const row = { role: "user", content: input.message };
    recordMessageProvenance(row, { sentIds: input.sentIds });
    input.session.messages.push(row, { role: "assistant", content: "", _interrupted: input.interrupted });
  },
}));

import { _resetInjectQueues, drainInjects, takeBackHeld } from "../../../agent-loop/inject-queue.js";
import { parseChatFrame, parseSessionSnapshot } from "../../../broker-transport/vendor/chat.js";
import { setChatHandler } from "../../../chat-ws/chat-handler.js";
import { buildManager } from "../../../chat-ws/manager.js";
import { attachMessageRouter } from "../../../chat-ws/message-router.js";
import { MAX_CHATS_IN_HAND, TOLD_WAITING_AFTER_MS, isInHand, receiveMessage } from "../../../chat-ws/received-messages.js";
import { activeChats, clients } from "../../../chat-ws/state.js";
import { recordMessageProvenance } from "../../../memory/session-message-provenance.js";
import { writeOp } from "../../../ops/op-store.js";
import { onChatHandlersDone, releaseOpFromSession, setSessionMessageReader, trackOpForSession } from "../../../ops/session-bridge.js";
import { holdTurnsDuring } from "../../../session/compaction-hold.js";
import * as projectFolder from "../../../session/project-folder.js";
import { getTurnRegistry, releaseTurn } from "../../../session/turn-lock.js";
import { PREPARATION_MAX_MS } from "../../../session/turn-order.js";
import { followRepeatedMessage } from "../repeated-message.js";
import { runChatTurn } from "../run-chat-turn.js";

type Frame = { type: string; event?: ServerEvent; liveOpIds?: string[]; _replay?: boolean };
let n = 0;
let chat: string;
let session: { messages: object[] };
let turns: Promise<void>[];
let finishCompact: () => Promise<void>;
let turnCtx: never;
let chatReads: number;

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
  run.failed = undefined;
  approvals.given = 0;
  chatReads = 0;
  prepare.mockReset().mockImplementation(async () => ({ apiKey: "k", provider: "xai", model: "grok-4.7", tools: [], images: [], cleanHistory: [] }));
  const chatWs = buildManager();
  const ctx = {
    chatWs, dataDir: "unused", flushSession: async () => {}, getOrCreateSession: () => session, saveSession: async () => {}, broadcastAll: () => 0,
    setActiveOnEvent: () => {}, setActiveRuntime: () => {}, setActiveBrowserSessionId: () => {}, sessionStore: { load: () => session },
  } as never;
  turnCtx = ctx;
  setSessionMessageReader(() => { chatReads++; return session.messages as never; }, () => session.messages.length > 0 ? String(session.messages.length) : null);
  // As lifecycle.ts wires it.
  setChatHandler((sessionId, message, attachments, meta, place) => {
    const turn = runChatTurn({ sessionId, message, attachments: attachments as never, ctx, requestRole: "operator", sseSink: null, ...meta, place, projectId: undefined } as never);
    turns.push(turn);
    return turn;
  });
});
afterEach(() => { vi.useRealTimers(); clients.clear(); activeChats.clear(); _resetInjectQueues(); releaseTurn(chat); if (run.failed) throw run.failed; });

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

  it("is stopped by a Stop, however long the compact takes, and saved as a stopped message", async () => {
    vi.useFakeTimers();
    compactRuns();
    const phone = device();
    await phone.send({ type: "chat", message: "never mind", clientMessageId: "m-1" });
    await phone.send({ type: "stop" });
    await vi.advanceTimersByTimeAsync(45_000);
    await finishCompact();
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all(turns);
    expect(run.messages).toEqual([]);
    expect(phone.events("error")).toEqual([expect.objectContaining({ message: "Stopped by user" })]);
    expect(phone.events("done")).toHaveLength(1);
    expect(session.messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: "user", content: "never mind" })]));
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

describe("a message posted again while its first try is still open", () => {
  /** The first POST: received, and its turn run for the page that sent it. */
  const post = (message: string): ServerEvent[] => {
    const got: ServerEvent[] = [];
    expect(receiveMessage(chat, { clientMessageId: "m-1" })).toBe(true);
    turns.push(runChatTurn({ sessionId: chat, message, attachments: [], ctx: turnCtx, requestRole: "operator", sseSink: (e: ServerEvent) => got.push(e), clientMessageId: "m-1", projectId: undefined } as never));
    return got;
  };
  const postAgain = () => {
    const got: ServerEvent[] = [];
    return { got, ended: followRepeatedMessage(chat, "m-1", (e) => got.push(e), new Promise(() => {})) };
  };

  it("hears why its turn never started, and ends", async () => {
    prepare.mockImplementationOnce(async () => { throw new Error("no such model"); });
    compactRuns();
    post("book the table");
    const again = postAgain();
    await finishCompact();
    await again.ended;
    expect(again.got.map((e) => e.type)).toEqual(["message_accepted", "error", "done"]);
  });

  it("hears the answer of a command, which has no turn, and ends", async () => {
    compactRuns();
    post("/approve go on");
    const again = postAgain();
    await finishCompact();
    await again.ended;
    expect(again.got.map((e) => e.type)).toEqual(["message_accepted", "stream", "done"]);
    expect(approvals.given).toBe(1);
  });

  it("waits for its own turn, whatever became of the one before", async () => {
    await device().send({ type: "chat", message: "earlier", clientMessageId: "m-0" });
    await settled();
    expect(activeChats.get(chat)?.done).toBe(true); // kept for a while
    compactRuns();
    post("book the table");
    const again = postAgain();
    let ended = false;
    void again.ended.then(() => { ended = true; });
    await new Promise((r) => setTimeout(r, 20));
    expect(ended).toBe(false);
    await finishCompact();
    await again.ended;
    expect(run.messages).toEqual(["earlier", "book the table"]);
    expect(again.got.at(-1)?.type).toBe("done");
  });

  it("does not take the end of the turn that still runs for its own", async () => {
    let post1: ReturnType<typeof postAgain> | undefined;
    let ready!: () => void;
    run.during = async () => {
      run.during = undefined;
      prepare.mockImplementationOnce(async () => { await new Promise<void>((r) => { ready = r; }); return { apiKey: "k", provider: "xai", model: "grok-4.7", tools: [], images: [], cleanHistory: [] }; });
      post("book the table");
      post1 = postAgain();
    };
    await device().send({ type: "chat", message: "earlier", clientMessageId: "m-0" });
    await turns[0];
    await vi.waitFor(() => expect(ready).toBeTypeOf("function"));
    expect(post1!.got.map((e) => e.type)).not.toContain("done");
    ready();
    await post1!.ended;
    expect(run.messages).toEqual(["earlier", "book the table"]);
  });

  const fails = (why: string, after = 0) => prepare.mockImplementationOnce(async () => { await new Promise((r) => setTimeout(r, after)); throw new Error(why); });

  it("does not take the failure of another message that waits for its own", async () => {
    fails("the other failed");
    fails("mine failed", 50);
    compactRuns();
    await device().send({ type: "chat", message: "another", clientMessageId: "m-0" });
    post("book the table");
    const again = postAgain();
    await finishCompact();
    await again.ended;
    expect(again.got.map((e) => e.type === "error" ? e.message : e.type)).toEqual(["message_accepted", "mine failed", "done"]);
  });

  it("nor while its own turn runs", async () => {
    compactRuns();
    const tab = device();
    await tab.send({ type: "subscribe" });
    post("book the table");
    const again = postAgain();
    run.during = async () => {
      fails("the other failed", 20);
      turns.push(runChatTurn({ sessionId: chat, message: "another", attachments: [], ctx: turnCtx, requestRole: "operator", sseSink: null, clientMessageId: "m-0", projectId: undefined } as never));
      await vi.waitFor(() => expect(tab.events("error")).toHaveLength(1));
    };
    await finishCompact();
    await again.ended;
    await settled();
    expect(again.got.map((e) => e.type)).not.toContain("error");
    expect(again.got.filter((e) => e.type === "done")).toHaveLength(1);
  });

  it("hears why the turn of a message sent over the socket never started", async () => {
    fails("mine failed");
    compactRuns();
    await device().send({ type: "chat", message: "book the table", clientMessageId: "m-1" });
    const again = postAgain();
    await finishCompact();
    await again.ended;
    expect(again.got.map((e) => e.type)).toEqual(["message_accepted", "error", "done"]);
  });
});

describe("a message queued when the user presses Stop", () => {
  const typed = (message: string, injectId: string) => ({ type: "inject", message, injectId });
  const quiet = async () => { for (let i = 0; i < 4; i++) { await settled(); await new Promise((r) => setTimeout(r, 40)); } };
  // Held for them alone: a turn somebody else starts reads none of it.
  const queued = () => { expect(drainInjects(chat)).toEqual([]); takeBackHeld(chat); return drainInjects(chat).map((i) => i.text); };

  it("stays queued when a running turn is stopped", async () => {
    const phone = device();
    run.during = async () => {
      await phone.send(typed("and a window seat", "i-1"));
      await phone.send({ type: "stop" });
    };
    await phone.send({ type: "chat", message: "book the table", clientMessageId: "m-1" });
    await quiet();
    expect(run.messages).toEqual(["book the table"]);
    expect(isInHand(chat, ["i-1"])).toBe(true);
    expect(queued()).toEqual(["and a window seat"]);
  });

  it("stays queued when a held turn is stopped", async () => {
    compactRuns();
    const phone = device();
    await phone.send({ type: "chat", message: "book the table", clientMessageId: "m-1" });
    await phone.send(typed("and a window seat", "i-1"));
    await phone.send({ type: "stop" });
    await finishCompact();
    await quiet();
    expect(run.messages).toEqual([]); // saved as stopped, never run
    expect(session.messages).toEqual([expect.objectContaining({ content: "book the table" }), expect.objectContaining({ _interrupted: true })]);
    expect(queued()).toEqual(["and a window seat"]);
  });

  it("goes with what the user types after the Stop, which runs", async () => {
    compactRuns();
    const phone = device();
    await phone.send({ type: "chat", message: "book the table", clientMessageId: "m-1" });
    await phone.send(typed("and a window seat", "i-1"));
    await phone.send({ type: "stop" });
    await phone.send(typed("make it lunch", "i-2"));
    await finishCompact();
    await quiet();
    expect(run.messages).toEqual(["and a window seat", "make it lunch"]);
  });

  it("runs when the user sends it again", async () => {
    compactRuns();
    const phone = device();
    await phone.send({ type: "chat", message: "book the table", clientMessageId: "m-1" });
    await phone.send(typed("and a window seat", "i-1"));
    await phone.send({ type: "stop" });
    await phone.send(typed("and a window seat", "i-2"));
    await finishCompact();
    await quiet();
    expect(run.messages).toEqual(["and a window seat"]);
  });
});

describe("a message typed while the one before is still held", () => {
  const typed = { type: "inject", message: "and a window seat", injectId: "i-1" };
  const promoted = async () => { await vi.waitFor(() => expect(run.messages).toEqual(["and a window seat"])); await settled(); };

  it("runs on its own when that one's turn fails before it starts, and only once", async () => {
    prepare.mockImplementationOnce(async () => { throw new Error("no such model"); });
    compactRuns();
    const phone = device();
    await phone.send({ type: "chat", message: "book the table", clientMessageId: "m-1" });
    await phone.send(typed);
    expect(run.messages).toEqual([]);
    await finishCompact();
    await promoted();
    await phone.send(typed);
    await settled();
    expect(run.messages).toEqual(["and a window seat"]);
  });

  it("runs too while a background worker of the chat is at work", async () => {
    writeOp({ id: `op_${chat}`, type: "freeform", task: "t", lane: "background", status: "running", createdAt: new Date().toISOString() } as never);
    trackOpForSession(`op_${chat}`, chat);
    prepare.mockImplementationOnce(async () => { throw new Error("no such model"); });
    compactRuns();
    const phone = device();
    await phone.send({ type: "chat", message: "book the table", clientMessageId: "m-1" });
    await phone.send(typed);
    await finishCompact();
    await promoted();
    releaseOpFromSession(`op_${chat}`);
  });

  it("starts at once when only a background worker of the chat is at work", async () => {
    writeOp({ id: `op_${chat}`, type: "freeform", task: "t", lane: "background", status: "running", createdAt: new Date().toISOString() } as never);
    trackOpForSession(`op_${chat}`, chat);
    try {
      await device().send(typed);
      await settled();
      expect(run.messages).toEqual(["and a window seat"]);
    } finally { releaseOpFromSession(`op_${chat}`); }
  });
});

describe("what is remembered of a message that leaves the chat no row", () => {
  it("a command answered without a turn is not done twice", async () => {
    const phone = device();
    const command = { type: "chat", message: "/approve go on", clientMessageId: "m-1" };
    await phone.send(command);
    await settled();
    expect(isInHand(chat, ["m-1"])).toBe(false);
    await phone.send(command);
    await settled();
    expect(approvals.given).toBe(1);
    expect(phone.events("message_accepted")).toHaveLength(2); // each time it was sent
  });

  it("a device with a new link hears that such a command was taken in, as does one that sends it again", async () => {
    const phone = device();
    await phone.send({ type: "subscribe" });
    await phone.send({ type: "chat", message: "/approve go on", clientMessageId: "m-1" });
    await settled();
    const heard = phone.events("inject_consumed");
    expect(heard).toEqual([{ type: "inject_consumed", injectId: "m-1" }]);
    const relinked = device();
    await relinked.send({ type: "subscribe" });
    expect(relinked.events("inject_consumed")).toEqual(heard);
    await relinked.send({ type: "chat", message: "/approve go on", clientMessageId: "m-1" });
    expect(relinked.events("inject_consumed")).toHaveLength(2);
    expect(approvals.given).toBe(1);
  });

  it("a second copy of a queued message is in hand as long as the first, and is not queued later", async () => {
    run.during = async () => {
      const phone = device();
      await phone.send({ type: "inject", message: "faster", injectId: "i-1" });
      await phone.send({ type: "inject", message: "faster", injectId: "i-2" });
      expect(isInHand(chat, ["i-1"])).toBe(true);
      expect(isInHand(chat, ["i-2"])).toBe(true);
      expect(drainInjects(chat)).toHaveLength(1);
      await phone.send({ type: "inject", message: "faster", injectId: "i-2" });
      expect(drainInjects(chat)).toEqual([]);
    };
    await device().send({ type: "chat", message: "book the table", clientMessageId: "m-1" });
    await settled();
  });

  it("a second copy can be sent again when the first came to nothing", async () => {
    const phone = device();
    const copy = (injectId: string) => phone.send({ type: "inject", message: "faster", injectId });
    prepare.mockImplementationOnce(async () => { throw new Error("no such model"); }).mockImplementationOnce(async () => { throw new Error("no such model"); });
    compactRuns();
    await phone.send({ type: "chat", message: "book the table", clientMessageId: "m-1" });
    await copy("i-1");
    await copy("i-2");
    await finishCompact();
    await vi.waitFor(() => expect(isInHand(chat, ["i-1"])).toBe(false));
    expect(run.messages).toEqual([]);
    await copy("i-2");
    await settled();
    expect(run.messages).toEqual(["faster"]);
  });

  it("a second copy is not run once the first was answered", async () => {
    const phone = device();
    const copy = (injectId: string) => phone.send({ type: "inject", message: "faster", injectId });
    prepare.mockImplementationOnce(async () => { throw new Error("no such model"); });
    compactRuns();
    await phone.send({ type: "chat", message: "book the table", clientMessageId: "m-1" });
    await copy("i-2");
    await copy("i-3");
    await finishCompact();
    await vi.waitFor(() => expect(run.messages).toEqual(["faster"]));
    await settled();
    expect(isInHand(chat, ["i-3"])).toBe(false);
    await copy("i-3");
    await settled();
    expect(run.messages).toEqual(["faster"]);
  });

  it("keeps a bounded number of chats", () => {
    receiveMessage("chat-oldest", { clientMessageId: "m-1" });
    for (let i = 0; i < MAX_CHATS_IN_HAND; i++) receiveMessage(`chat-bound-${i}`, { clientMessageId: "m-1" });
    expect(isInHand("chat-oldest", ["m-1"])).toBe(false);
    expect(isInHand(`chat-bound-${MAX_CHATS_IN_HAND - 1}`, ["m-1"])).toBe(true);
  });

  it("reads the saved chat only when it changed since", async () => {
    const phone = device();
    await phone.send({ type: "chat", message: "one", clientMessageId: "m-1" });
    expect(chatReads).toBe(0); // no chat saved yet
    await settled();
    const after = chatReads;
    await phone.send({ type: "chat", message: "one", clientMessageId: "m-1" });
    await phone.send({ type: "chat", message: "two", clientMessageId: "m-2" });
    expect(chatReads).toBe(after);
    await settled();
    expect(run.messages).toEqual(["one", "two"]);
  });
});

describe("several messages while the first is not running yet", () => {
  const say = (message: string, clientMessageId: string) => ({ type: "chat", message, clientMessageId });
  const quiet = async () => { for (let i = 0; i < 4; i++) { await settled(); await new Promise((r) => setTimeout(r, 20)); } };
  /** Whether each turn was cut off while it ran, by its message. */
  const cutOff = () => {
    const seen: Record<string, boolean> = {};
    run.during = async () => {
      const mine = getTurnRegistry().holder(chat)!.abortController; // what a turn that replaces it aborts
      const message = run.messages.at(-1)!;
      await new Promise((r) => setTimeout(r, 30));
      seen[message] = mine.signal.aborted;
    };
    return seen;
  };
  const kept = () => session.messages.filter((m) => (m as { role: string }).role === "user").map((m) => (m as { content: string }).content);

  it("sent as chat messages, join the queue in order, each once, under their own ids", async () => {
    const seen = cutOff();
    compactRuns();
    const phone = device();
    await phone.send({ type: "subscribe" });
    await phone.send(say("one", "m-1"));
    await phone.send(say("two", "m-2"));
    await phone.send(say("three", "m-3"));
    await phone.send(say("three", "m-3"));
    expect(phone.events("inject_queued").map((e) => (e as { injectId: string }).injectId)).toEqual(["m-2", "m-3", "m-3"]);
    await finishCompact();
    await quiet();
    expect(kept()).toEqual(["one", "two", "three"]);
    expect(seen).toEqual({ one: false, two: false, three: false });
    expect(phone.events("inject_consumed").map((e) => (e as { injectId: string }).injectId)).toEqual(["m-2", "m-3"]);
    expect(phone.events("user_message")).toContainEqual({ type: "user_message", text: "three", clientMessageId: "m-3" });
  });

  it("a turn that fails before it starts takes down no other message", async () => {
    prepare.mockImplementation(async ({ message }: { message: string }) => { if (message === "two") throw new Error("no such model"); return { apiKey: "k", provider: "xai", model: "grok-4.7", tools: [], images: [], cleanHistory: [] }; });
    compactRuns();
    const phone = device();
    for (const [message, id] of [["one", "m-1"], ["two", "m-2"], ["three", "m-3"]]) await phone.send(say(message, id));
    await finishCompact();
    await quiet();
    expect(kept()).toEqual(["one", "three"]);
    expect(phone.events("error")).toHaveLength(1);
  });

  it("one sent as nothing runs yet goes behind those that wait", async () => {
    prepare.mockImplementationOnce(async () => { throw new Error("no such model"); });
    compactRuns();
    const phone = device();
    await phone.send(say("one", "m-1"));
    await phone.send({ type: "inject", message: "two", injectId: "i-2" });
    let last: Promise<void> | undefined;
    // The instant the first came to nothing.
    onChatHandlersDone(chat, () => { last = phone.send({ type: "inject", message: "three", injectId: "i-3" }); });
    await finishCompact();
    await quiet();
    await last;
    expect(kept()).toEqual(["two", "three"]);
  });

  it("sent back to back in one go, are no less in order", async () => {
    const phone = device();
    await Promise.all([phone.send(say("one", "m-1")), phone.send(say("two", "m-2")), phone.send(say("three", "m-3"))]);
    await quiet();
    expect(kept()).toEqual(["one", "two", "three"]);
  });

  it("posted, run one after the other, and none cuts off the one before", async () => {
    const seen = cutOff();
    compactRuns();
    for (const id of ["m-1", "m-2", "m-3"]) {
      turns.push(runChatTurn({ sessionId: chat, message: id, attachments: [], ctx: turnCtx, requestRole: "operator", sseSink: () => {}, clientMessageId: id, projectId: undefined } as never));
    }
    await finishCompact();
    await quiet();
    expect(kept()).toEqual(["m-1", "m-2", "m-3"]);
    expect(seen).toEqual({ "m-1": false, "m-2": false, "m-3": false });
  });

  it("are the owner's own, from the phone they were sent on, when they become a turn", async () => {
    const metas: unknown[] = [];
    let ended!: () => void;
    setChatHandler((_id, _message, _files, meta) => { metas.push(meta); return new Promise<void>((r) => { ended = r; }); });
    const phone = device();
    await phone.send(say("/compact", "m-1"));
    await phone.send({ ...say("two", "m-2"), origin: "mobile" });
    ended();
    await vi.waitFor(() => expect(metas).toHaveLength(2));
    expect(metas[1]).toEqual({ clientMessageId: "m-2", injectId: "m-2", typed: true, channel: "mobile" });
    ended();
  });

  it("a command is not read as words by the turn being prepared", async () => {
    let ready!: () => void;
    prepare.mockImplementationOnce(async () => { await new Promise<void>((r) => { ready = r; }); return { apiKey: "k", provider: "xai", model: "grok-4.7", tools: [], images: [], cleanHistory: [] }; });
    const phone = device();
    await phone.send(say("one", "m-1"));
    await phone.send(say("/approve go on", "m-2"));
    await vi.waitFor(() => expect(approvals.given).toBe(1));
    expect(drainInjects(chat)).toEqual([]);
    ready();
    await quiet();
    expect(kept()).toEqual(["one"]);
  });

  it("sent after a Stop, waits until the stopped turn is saved, and is the owner's next turn", async () => {
    const phone = device();
    run.during = async () => {
      run.during = undefined;
      await phone.send({ type: "stop" });
      await phone.send(say("two", "m-2"));
      await new Promise((r) => setTimeout(r, 50)); // it winds down
      expect(run.messages).toEqual(["one"]);
    };
    await phone.send(say("one", "m-1"));
    await quiet();
    expect(kept()).toEqual(["one", "two"]);
    expect(phone.events("inject_queued")).toEqual([]);
  });
});

describe("the chat's line, whichever way a message comes", () => {
  const READY = { apiKey: "k", provider: "xai", model: "grok-4.7", tools: [], images: [], cleanHistory: [] };
  const say = (message: string, clientMessageId: string) => ({ type: "chat", message, clientMessageId });
  const inject = (message: string, injectId: string) => ({ type: "inject", message, injectId });
  const kept = () => session.messages.filter((m) => (m as { role: string }).role === "user").map((m) => (m as { content: string }).content);
  const quiet = async () => { for (let i = 0; i < 5; i++) { await settled(); await new Promise((r) => setTimeout(r, 20)); } };
  /** An HTTP post, with what its caller hears. */
  const post = (message: string, turnAbort?: AbortController) => {
    const heard: ServerEvent[] = [];
    const turn = runChatTurn({ sessionId: chat, message, attachments: [], ctx: turnCtx, requestRole: "operator", sseSink: (e: ServerEvent) => heard.push(e), projectId: undefined, ...(turnAbort ? { turnAbort } : {}) } as never);
    turns.push(turn);
    return { heard, turn };
  };
  const hangs = () => prepare.mockImplementationOnce(() => new Promise(() => {}));

  it("answers posts, commands and typed messages in the order they came", async () => {
    compactRuns();
    const phone = device();
    await phone.send(say("one", "m-1"));
    await phone.send(inject("two", "i-2"));
    post("three");
    await phone.send(inject("four", "i-4"));
    void phone.send(say("/five now", "m-5"));
    await phone.send(inject("six", "i-6"));
    await finishCompact();
    await vi.waitFor(async () => { await quiet(); expect(kept()).toHaveLength(6); });
    expect(kept().map((text) => /one|two|three|four|five|six/.exec(text)?.[0])).toEqual(["one", "two", "three", "four", "five", "six"]);
  });

  it("answers what is sent after a Stop, though the message it was pressed for is still ending", async () => {
    let fail!: () => void;
    prepare.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error("late")); }));
    const phone = device();
    await phone.send(say("A", "m-a"));
    await vi.waitFor(() => expect(fail).toBeTypeOf("function"));
    await phone.send({ type: "stop" });
    const late: Promise<unknown> = phone.send(say("B", "m-b"));
    fail();
    await late;
    await quiet();
    expect(run.messages).toEqual(["B"]);
    expect(kept()).toEqual(["A", "B"]);
  });

  it("a Stop ends a preparation that hangs, keeps its message, and the next one is answered", async () => {
    hangs();
    const phone = device();
    await phone.send({ type: "subscribe" });
    await phone.send(say("A", "m-a"));
    await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
    await phone.send({ type: "stop" });
    await vi.waitFor(() => expect(kept()).toEqual(["A"]));
    expect(phone.events("message_accepted")).toEqual([{ type: "message_accepted", clientMessageId: "m-a" }]);
    expect(phone.events("done")).toHaveLength(1);
    expect(getTurnRegistry().hasActiveTurn(chat)).toBe(false);
    await phone.send(say("B", "m-b"));
    await quiet();
    expect(kept()).toEqual(["A", "B"]);
    expect(run.messages).toEqual(["B"]);
  });

  it("a preparation that never ends is given up in time, said to have failed, and what waits is answered", async () => {
    vi.useFakeTimers();
    hangs();
    const phone = device();
    await phone.send(say("A", "m-a"));
    await vi.advanceTimersByTimeAsync(100);
    await phone.send(say("B", "m-b"));
    await vi.advanceTimersByTimeAsync(PREPARATION_MAX_MS);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(phone.events("error").map((e) => (e as { message: string }).message)).toEqual([expect.stringContaining("could not be prepared")]);
    expect(kept()).toEqual(["B"]);
    expect(isInHand(chat, ["m-a"])).toBe(false); // and can be sent again
  });

  it("a Stop tells a caller whose post still waits, and saves nothing of it", async () => {
    hangs();
    const phone = device();
    await phone.send(say("A", "m-a"));
    const waiting = post("B");
    await phone.send({ type: "stop" });
    await waiting.turn;
    expect(waiting.heard.map((e) => e.type === "error" ? e.message : e.type)).toEqual(["This turn was stopped before it started.", "done"]);
    await quiet();
    expect(kept()).toEqual(["A"]);
  });

  it("a caller with its own way to stop waits for nobody: it is refused, or stopped by it", async () => {
    hangs();
    await device().send(say("A", "m-a"));
    expect(post("B", new AbortController()).heard.map((e) => e.type)).toEqual(["error", "done"]);
    await device().send({ type: "stop" });
    await vi.waitFor(() => expect(getTurnRegistry().hasActiveTurn(chat)).toBe(false));
    await quiet();
    hangs();
    const stop = new AbortController();
    const own = post("C", stop);
    await new Promise((r) => setTimeout(r, 20));
    stop.abort();
    await own.turn;
    expect(own.heard.map((e) => e.type)).toEqual(["error", "done"]);
    expect(kept()).toEqual(["A"]);
  });

  it("goes on when a turn throws as it ends", async () => {
    vi.spyOn(projectFolder, "takeBoundFolder").mockImplementationOnce(() => { throw new Error("no folder"); });
    prepare.mockResolvedValue(READY);
    const phone = device();
    await phone.send(say("A", "m-a"));
    await quiet();
    expect(getTurnRegistry().hasActiveTurn(chat)).toBe(false);
    await phone.send(say("B", "m-b"));
    await quiet();
    expect(kept()).toEqual(["A", "B"]);
  });
});
