// However a chat turn ends, the words its page and phone show of it are the words
// its chat keeps, and the app's own lines are never kept as the model's.
//
// Drives the real turn loop, event pump, event wiring, save and chat channel with a
// scripted model, then reads three copies of the reply: the page's store and a
// phone's timeline, fed the frames their socket was sent, and the saved rows.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebSocket } from "ws";

const given = vi.hoisted(() => ({ adapter: null as unknown, minutes: 0 }));
vi.mock("../src/canonical-loop/chat-runner/register-adapter.js", () => ({
  registerAdapterForChat: async (opId: string) => {
    const { registerAdapterForOp } = await import("../src/canonical-loop/runtime.js");
    registerAdapterForOp(opId, () => given.adapter as never);
  },
}));
vi.mock("../src/config.js", async (original) => {
  const real = await original<typeof import("../src/config.js")>();
  return { ...real, getRuntimeConfig: () => ({ ...real.getRuntimeConfig(), requestTimeLimitMinutes: given.minutes }) };
});
vi.mock("../src/routes/chat/system-prompt-augmentations.js", () => ({ augmentSystemPrompt: async () => {} }));

import { setAriRequired } from "../src/ari-kernel/state.js";
import { parseChatFrame } from "../src/broker-transport/vendor/chat.js";
import { replaceLane } from "../src/broker-transport/vendor/timeline.js";
import type { AdapterReport } from "../src/canonical-loop/adapter-contract.js";
import { awaitIdle, resetBus, resetCanonicalRuntime, resetScheduler } from "../src/canonical-loop/index.js";
import { buildManager } from "../src/chat-ws/manager.js";
import { activeChats, clients } from "../src/chat-ws/state.js";
import { createPromptTelemetry, measurePromptSection } from "../src/prompt-telemetry.js";
import { runCanonicalChat } from "../src/routes/chat/run-chat-turn/canonical-run.js";
import { installEventWiring } from "../src/routes/chat/run-chat-turn/event-wiring.js";
import { ReplyText } from "../src/routes/chat/run-chat-turn/reply-text.js";
import { acquireTurn, releaseTurn } from "../src/session/turn-lock.js";
import { stampedDefaultPolicy, ToolPolicy } from "../src/tool-policy/index.js";
import type { ServerEvent, Session, ToolDefinition } from "../src/types.js";
import { FakeAdapter, type TurnPlan } from "./canonical-loop/fake-adapter.js";

const read: ToolDefinition = { name: "read", description: "read", parameters: { type: "object", properties: {} }, execute: async () => ({ content: "ok" }) };

const dataDir = mkdtempSync(join(tmpdir(), "lax-shown-"));
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

let seq = 0;
const say = (words: string): TurnPlan["reports"] => words.split(" ").map((w) => ({ delayMs: 1, report: { kind: "stream_chunk", body: { delta: `${w} ` } } }));
const row = (text: string): TurnPlan["reports"][number] => ({ report: { kind: "message_finalized", message: { messageId: `m-${++seq}`, role: "assistant", content: { text } } } });
const ends = (terminalReason?: "done" | "error"): TurnPlan["result"] => ({ providerState: { adapterName: "fake", adapterVersion: "0.0.1", providerPayload: {} }, terminalReason });
/** A step that says `words` and reads a file. */
const step = (words: string): TurnPlan => {
  const call = { toolCallId: `c${++seq}`, tool: "read", args: { path: `f${seq}` } };
  return {
    reports: [...say(words), { report: { kind: "message_finalized", message: { messageId: `m-${seq}`, role: "assistant", content: { text: `${words} `, toolCalls: [call] } } } }, { report: { kind: "tool_call_requested", call } }],
    result: ends(),
  };
};
const last = (words: string): TurnPlan => ({ reports: [...say(words), row(`${words} `)], result: ends("done") });
/** A step the model never finishes: it says `words`, then nothing for a long time. */
const hangs = (words: string): TurnPlan => ({ reports: [...say(words), { delayMs: 60_000, report: { kind: "heartbeat" } as AdapterReport }], result: ends("done") });
const throws = (words: string, error: Error): TurnPlan => ({ reports: say(words), result: ends(), throwInsteadOfReturning: error });
const dropped = () => new Error("socket hang up");
const overWindow = () => Object.assign(new Error("prompt is too long: 250000 tokens > 200000 maximum"), { status: 400 });

type Item = { kind: string; text: string };
/** The page's store and a phone's timeline of the reply, fed the frames of one socket. */
function viewers(sessionId: string) {
  const js = (f: string) => readFileSync(new URL("../public/js/" + f, import.meta.url), "utf8");
  const files = ["agentxos-timeline.js", "chat-stream-blocks.js", "chat-stream-reducer.js", "chat-stream-admit.js", "chat-stream-store.js"];
  const store = new Function("window", `${files.map(js).join("\n;\n")}; return window.ChatStreamStore;`)({}) as {
    applyEvent(id: string, e: unknown): void;
    get(id: string): { content: string; blocks: Array<{ id: string; type: string; text: string }>; toolEvents: Array<{ type: string; afterBlock: string | null }> };
  };
  // The phone draws a tool as an item of its own. An error ends its reply, and what
  // comes after opens another (its chat/reducer.ts): a replace reaches the open one only.
  let phone: Item[] = [];
  let ended: Item[] = [];
  const get = (raw: string) => {
    const frame = parseChatFrame(JSON.parse(raw), sessionId);
    const f = JSON.parse(raw);
    if (f.type === "event") store.applyEvent(sessionId, f.event);
    const e = frame?.event;
    if (e?.type === "tool_start") phone.push({ kind: "tool", text: "" });
    if (e?.type === "error") { ended = [...ended, ...phone]; phone = []; }
    if (e?.type !== "stream") return;
    if ("replace" in e) {
      phone = replaceLane(phone, e.text, {
        laneText: (i) => (i.kind === "text" ? i.text : null), withText: (i, text) => ({ ...i, text }), create: (text) => ({ kind: "text", text }),
      });
    } else if (phone.at(-1)?.kind === "text") phone[phone.length - 1].text += e.delta;
    else phone.push({ kind: "text", text: e.delta });
  };
  const ws = { readyState: 1, bufferedAmount: 0, send: get } as unknown as WebSocket;
  clients.set(ws, new Set([sessionId]));
  return {
    page: () => store.get(sessionId).content,
    /** The page's blocks and the tools under them, in the order they are drawn. */
    pageOrder: () => {
      const e = store.get(sessionId);
      return e.blocks.flatMap((b) => [...wordsOf(b.text), ...e.toolEvents.filter((t) => t.type === "start" && t.afterBlock === b.id).map(() => "tool")]);
    },
    phone: () => [...ended, ...phone].map((i) => i.text).join(""),
    phoneOrder: () => [...ended, ...phone].flatMap((i) => (i.kind === "tool" ? ["tool"] : wordsOf(i.text))),
  };
}
const wordsOf = (text: string): string[] => text.match(/\bw\d+\b/g) ?? [];

/** Run one turn over `script`. `stopWhenShown`: the owner presses Stop once the page shows it. */
async function turn(script: TurnPlan[], how: { stopWhenShown?: string; limitMs?: number } = {}) {
  const sessionId = `chat-shown-${process.pid}-${++seq}`;
  given.adapter = new FakeAdapter({ script });
  given.minutes = (how.limitMs ?? 0) / 60_000;
  const view = viewers(sessionId);
  const abortController = new AbortController();
  acquireTurn(sessionId, abortController);
  const section = { id: "s", label: "S", type: "static", policy: "required", text: "s", measurement: measurePromptSection("s", "static", "s") };
  const prepared = {
    provider: "anthropic", apiKey: "k", model: "m", systemPrompt: "s", tools: [read], cleanHistory: [], images: [], temperature: 0,
    maxIterations: 9, reasoningEffort: "medium", renderedPromptSections: [section], localModelCapabilityProfile: null,
    promptTelemetry: createPromptTelemetry({ profile: "full", provider: "anthropic", model: "m", prompt: "s", tools: [read], allToolCount: 1, historyMessageCount: 0, sections: [section.measurement] as never }),
  };
  const learned = vi.fn(async (_turn: { agentResponse: string }) => {});
  const ctx = {
    chatWs: buildManager(), dataDir, setActiveOnEvent() {}, setActiveBrowserSessionId() {}, setActiveRuntime() {},
    security: { evaluate: () => ({ allowed: true, reason: "ok" }) }, toolPolicy: new ToolPolicy(stampedDefaultPolicy()),
    memoryManager: { persistTurn: learned }, saveSession() {}, flushSession: async () => {}, broadcastAll() {},
  };
  // What a messaging bridge or a caller assembles of the reply.
  const reader = new ReplyText();
  const wiring = await installEventWiring({
    sessionId, message: "go", typed: "go", attachments: [], prepared: prepared as never, ctx: ctx as never, abortController, onChatRegistered: () => {},
    emitSse: (e: ServerEvent) => {
      if (e.type === "tool_start" || e.type === "tool_end") reader.toolBoundary();
      if (e.type === "stream") { if ("replace" in e) { if (e.repair) reader.repair(); else reader.set(e.text); } else reader.append(e.delta); }
    },
  });
  const session = { id: sessionId, messages: [], updatedAt: 0 } as unknown as Session;
  const events: ServerEvent[] = [];
  const running = runCanonicalChat({
    message: "go", sessionId, prepared: prepared as never, sessionTools: [read], session, ctx: ctx as never, requestRole: "operator", channel: "web",
    threatEngine: wiring.threatEngine, abortSignal: abortController.signal, emitSse: () => {},
    primaryEventProxy: (e) => { events.push(e); wiring.primaryEventProxy(e); },
    wrappedOnEvent: wiring.wrappedOnEvent, getFullResponseText: wiring.getFullResponseText, openStep: wiring.openStep,
  });
  if (how.stopWhenShown) {
    await vi.waitFor(() => expect(view.page()).toContain(how.stopWhenShown), { timeout: 5_000, interval: 2 });
    abortController.abort();
  }
  await running;
  releaseTurn(sessionId);
  const rows = session.messages as Array<{ role: string; content?: unknown; _interrupted?: true; _error?: { code: string } }>;
  const spoken = rows.filter((m) => m.role === "assistant" && typeof m.content === "string" && !m._interrupted && !m._error).map((m) => m.content as string);
  return { ...view, events, reader: reader.value, saved: spoken.join("\n"), learned: learned.mock.calls.map(([t]) => t.agentResponse).join("\n"), end: rows.at(-1)! };
}

/** The three copies hold `words`, and nothing the app wrote is kept as the model's. */
function holds(t: Awaited<ReturnType<typeof turn>>, words: string) {
  const want = words.split(" ");
  expect({ page: wordsOf(t.page()), phone: wordsOf(t.phone()), reader: wordsOf(t.reader), saved: wordsOf(t.saved) }).toEqual({ page: want, phone: want, reader: want, saved: want });
  expect(t.saved).not.toMatch(/I stopped here|Checkpoint saved|Error:/);
  expect(t.learned).not.toMatch(/I stopped here|Checkpoint saved|Error:/);
  expect(wordsOf(t.learned)).toEqual(want);
}

beforeEach(() => { setAriRequired(false); activeChats.clear(); clients.clear(); });
afterEach(async () => {
  await awaitIdle(3_000).catch(() => undefined);
  resetScheduler(); resetCanonicalRuntime(); resetBus(); setAriRequired(true);
});

describe("the words shown of a turn are the words saved of it", () => {
  it("a finished turn", async () => {
    holds(await turn([step("w1 w2"), last("w3 w4")]), "w1 w2 w3 w4");
  });

  it("Stop in a later step", async () => {
    const t = await turn([step("w1 w2"), hangs("w3 w4")], { stopWhenShown: "w4" });
    holds(t, "w1 w2 w3 w4");
    expect(t.end._interrupted).toBe(true);
  });

  it.each([
    ["the first step", [hangs("w1 w2")], "w1 w2"],
    ["a later step", [step("w1 w2"), hangs("w3 w4")], "w1 w2 w3 w4"],
    ["a later step, after an error the turn got past", [step("w1"), throws("w8", dropped()), step("w2"), hangs("w3 w4")], "w1 w2 w3 w4"],
  ])("the time limit in %s", async (_name, script, words) => {
    const t = await turn(script, { limitMs: 2_500 });
    expect(t.page()).toContain("the time limit for a single request");
    holds(t, words);
    // A limit stops a turn; it did not fail on the error before it.
    expect(t.end._interrupted).toBe(true);
  });

  it("an error that ends the turn in a later step", async () => {
    const t = await turn([step("w1 w2"), throws("w3 w4", Object.assign(new Error("401 invalid x-api-key"), { status: 401 }))]);
    holds(t, "w1 w2 w3 w4");
    expect(t.end._error?.code).toBe("adapter_error_permanent");
  });

  it("an error the provider reports in a later step, with nothing finished", async () => {
    const t = await turn([step("w1 w2"), { reports: [...say("w3 w4"), { report: { kind: "error", code: "refused", message: "invalid request", retryable: false } }], result: ends("error") }]);
    holds(t, "w1 w2 w3 w4");
    expect(t.end._error?.code).toBe("refused");
  });
});

describe("a step that is tried again takes back only its own words", () => {
  it.each([
    ["the connection dropped", dropped],
    ["the request was over the window", overWindow],
  ])("%s", async (_name, error) => {
    const t = await turn([step("w1"), step("w2"), step("w3"), throws("w8 w9", error()), last("w4 w5")]);
    holds(t, "w1 w2 w3 w4 w5");
    expect(t.pageOrder()).toEqual(["w1", "tool", "w2", "tool", "w3", "tool", "w4", "w5"]);
    expect(t.phoneOrder()).toEqual(t.pageOrder());
  });

  it("the provider's own report of the drop is not shown beside the line that says it is tried again", async () => {
    const reported: TurnPlan = { reports: [...say("w8 w9"), { report: { kind: "error", code: "transport_error", message: "socket hang up", retryable: false } }], result: ends("error") };
    const t = await turn([step("w1 w2"), reported, last("w3")]);
    holds(t, "w1 w2 w3");
    expect(t.phoneOrder()).toEqual(["w1", "w2", "tool", "w3"]);
    expect(t.events.filter((e) => e.type === "error").map((e) => (e as { message: string }).message)).toEqual([expect.stringMatching(/^adapter_retry: .*retrying \(1\//)]);
  });

  it("twice in one turn, in two steps", async () => {
    const t = await turn([step("w1"), throws("w7", dropped()), step("w2"), step("w3"), throws("w8", dropped()), throws("w9", dropped()), last("w4 w5")]);
    holds(t, "w1 w2 w3 w4 w5");
    expect(t.pageOrder()).toEqual(["w1", "tool", "w2", "tool", "w3", "tool", "w4", "w5"]);
    expect(t.phoneOrder()).toEqual(t.pageOrder());
  });

  it("in the first step, and the owner stops the second try", async () => {
    holds(await turn([throws("w8 w9", dropped()), hangs("w1 w2")], { stopWhenShown: "w2" }), "w1 w2");
  });

  it("keeps the paragraph between the steps for a reader that has no error line", async () => {
    const t = await turn([step("w1"), throws("w8", dropped()), last("w2")]);
    expect(t.reader).toBe("w1 \n\nw2 ");
  });

  it("a model's rewritten step leaves the earlier ones", async () => {
    const t = await turn([step("w1 w2"), { reports: [...say("w3 w9"), { report: { kind: "stream_redact", replacementText: "w3 " } }, row("w3 ")], result: ends("done") }]);
    holds(t, "w1 w2 w3");
  });
});
