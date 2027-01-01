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
vi.mock("../src/local-runtimes/cache.js", async (original) => ({
  ...await original<typeof import("../src/local-runtimes/cache.js")>(),
  ollamaNativeRootForChatBase: (base: string | undefined) => (base?.startsWith("http://127.0.0.1:11434") ? "http://127.0.0.1:11434" : null),
}));
vi.mock("../src/routes/chat/system-prompt-augmentations.js", () => ({ augmentSystemPrompt: async () => {} }));

import { parseChatFrame } from "../src/broker-transport/vendor/chat.js";
import { replaceLane } from "../src/broker-transport/vendor/timeline.js";
import type { Adapter, AdapterReport } from "../src/canonical-loop/adapter-contract.js";
import { AnthropicAdapter } from "../src/canonical-loop/adapters/anthropic.js";
import { CodexAdapter } from "../src/canonical-loop/adapters/codex.js";
import { GeminiNativeAdapter } from "../src/canonical-loop/adapters/gemini-native.js";
import { createOpenAICompatAdapter } from "../src/canonical-loop/adapters/openai-compat.js";
import { awaitIdle, resetBus, resetCanonicalRuntime, resetScheduler } from "../src/canonical-loop/index.js";
import { buildManager } from "../src/chat-ws/manager.js";
import { replayBufferedEvents } from "../src/chat-ws/replay.js";
import { activeChats, clients } from "../src/chat-ws/state.js";
import { projectSessionForUI } from "../src/memory/session-ui-projection.js";
import { createPromptTelemetry, measurePromptSection } from "../src/prompt-telemetry.js";
import { runCanonicalChat } from "../src/routes/chat/run-chat-turn/canonical-run.js";
import { installEventWiring } from "../src/routes/chat/run-chat-turn/event-wiring.js";
import { ReplyText } from "../src/routes/chat/run-chat-turn/reply-text.js";
import { PROVIDER_IDS, type ProviderId } from "../src/providers/provider-ids.js";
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

type Item = { kind: string; text: string; id?: string };
/** The page's store and a phone's timeline of the reply, fed the frames of one socket.
 *  `later`: they subscribe when `link` is called, and again each time it is. */
function viewers(sessionId: string, later = false) {
  const js = (f: string) => readFileSync(new URL("../public/js/" + f, import.meta.url), "utf8");
  const files = ["agentxos-timeline.js", "chat-stream-blocks.js", "chat-stream-reducer.js", "chat-stream-admit.js", "chat-stream-store.js"];
  const store = new Function("window", `${files.map(js).join("\n;\n")}; return window.ChatStreamStore;`)({}) as {
    applyEvent(id: string, e: unknown): void;
    get(id: string): { content: string; blocks: Array<{ id: string; type: string; text: string }>; toolEvents: Array<{ type: string; afterBlock: string | null }>; stopNote: { reason: string; debug: string | null; firedBy: string | null } | null };
  };
  // The phone draws a tool as an item of its own. An error or a stop ends its reply, and what
  // comes after opens another (its chat/reducer.ts): a replace reaches the open one only.
  let phone: Item[] = [];
  let closed: Item[][] = [];
  const get = (raw: string) => {
    const frame = parseChatFrame(JSON.parse(raw), sessionId);
    const f = JSON.parse(raw);
    if (f.type === "event") store.applyEvent(sessionId, f.event);
    const e = frame?.event;
    // A call it holds moves to where it is told again.
    if (e?.type === "tool_start") phone = [...phone.filter((i) => !i.id || i.id !== e.toolCallId), { kind: "tool", text: "", id: e.toolCallId }];
    if (e?.type === "error" || e?.type === "stopped") { closed = [...closed, phone]; phone = []; }
    if (e?.type !== "stream") return;
    if ("replace" in e) {
      phone = replaceLane(phone, e.text, {
        laneText: (i) => (i.kind === "text" ? i.text : null), withText: (i, text) => ({ ...i, text }), create: (text) => ({ kind: "text", text }),
      });
    } else if (phone.at(-1)?.kind === "text") phone[phone.length - 1].text += e.delta;
    else phone.push({ kind: "text", text: e.delta });
  };
  const ws = { readyState: 1, bufferedAmount: 0, send: get } as unknown as WebSocket;
  if (!later) clients.set(ws, new Set([sessionId]));
  return {
    /** A phone reads the history again on a new link, and keeps only the reply still open. */
    link: () => {
      closed = [];
      replayBufferedEvents(ws, sessionId);
      clients.set(ws, new Set([sessionId]));
    },
    /** The phone's replies as it draws them: each text block, exactly, and each tool. */
    phoneBlocks: () => [...closed, phone].map((r) => r.map((i) => (i.kind === "tool" ? "tool" : i.text))).filter((r) => r.length > 0),
    /** The phone's replies, one up to each error. */
    phoneReplies: () => [...closed, phone].map((r) => r.map((i) => (i.kind === "tool" ? "tool" : wordsOf(i.text).join(" "))).filter(Boolean).join(" ")),
    page: () => store.get(sessionId).content,
    /** The notice the page draws under a reply that was stopped. */
    pageStopNote: () => store.get(sessionId).stopNote,
    /** The page's blocks and the tools under them, in the order they are drawn. */
    pageOrder: () => {
      const e = store.get(sessionId);
      return e.blocks.flatMap((b) => [...wordsOf(b.text), ...e.toolEvents.filter((t) => t.type === "start" && t.afterBlock === b.id).map(() => "tool")]);
    },
    phone: () => [...closed, phone].map((r) => r.map((i) => i.text).join("")).join("\n"),
    phoneOrder: () => [...closed.flat(), ...phone].flatMap((i) => (i.kind === "tool" ? ["tool"] : wordsOf(i.text))),
  };
}
const wordsOf = (text: string): string[] => text.match(/\bw\d+\b/g) ?? [];
const paragraphs = (text: string): string[] => text.split("\n\n").map((p) => p.trim());
/** The words and error lines of a page's reply, in order. */
const linesOf = (text: string): string[] => text.match(/\bw\d+\b|Error: \w+/g) ?? [];

/** Run one turn over `script`. `stopWhenShown`: the owner presses Stop once the page shows it.
 *  `linkWhenShown`: once the page shows it, a device that watched so far links again and
 *  another opens the chat. */
async function turn(script: TurnPlan[], how: { stopWhenShown?: string; limitMs?: number; linkWhenShown?: string; adapter?: Adapter; stopButton?: true } = {}) {
  const sessionId = `chat-shown-${process.pid}-${++seq}`;
  given.adapter = how.adapter ?? new FakeAdapter({ script });
  given.minutes = (how.limitMs ?? 0) / 60_000;
  const view = viewers(sessionId);
  const again = viewers(sessionId), late = viewers(sessionId, true);
  let linked = !how.linkWhenShown;
  const noteShown = () => {
    if (linked || !view.page().includes(how.linkWhenShown!)) return;
    linked = true;
    again.link();
    late.link();
  };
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
      if (e.type === "tool_start" || e.type === "tool_end" || e.type === "error") reader.toolBoundary();
      if (e.type === "stream") { if ("replace" in e) { if (e.repair) reader.repair(); else reader.set(e.text); } else reader.append(e.delta); }
    },
  });
  const session = { id: sessionId, messages: [], updatedAt: 0 } as unknown as Session;
  const events: ServerEvent[] = [];
  const running = runCanonicalChat({
    message: "go", sessionId, prepared: prepared as never, sessionTools: [read], session, ctx: ctx as never, requestRole: "operator", channel: "web",
    threatEngine: wiring.threatEngine, abortSignal: abortController.signal, emitSse: () => {},
    primaryEventProxy: (e) => { events.push(e); wiring.primaryEventProxy(e); noteShown(); },
    wrappedOnEvent: wiring.wrappedOnEvent, getFullResponseText: wiring.getFullResponseText, openStep: wiring.openStep,
  });
  if (how.stopWhenShown) {
    await vi.waitFor(() => expect(view.page()).toContain(how.stopWhenShown), { timeout: 5_000, interval: 2 });
    if (how.stopButton) ctx.chatWs.stopChat(sessionId);
    abortController.abort();
  }
  await running;
  if (how.linkWhenShown) { noteShown(); expect(linked).toBe(true); }
  releaseTurn(sessionId);
  const rows = session.messages as Array<{ role: string; content?: unknown; _interrupted?: true; _error?: { code: string } }>;
  const spoken = rows.filter((m) => m.role === "assistant" && typeof m.content === "string" && !m._interrupted && !m._error).map((m) => m.content as string);
  /** The reply as a page draws it from the saved chat, opened again. */
  const reopened = () => projectSessionForUI(session).messages.at(-1) as { content: string; _turnEnd?: string; _stopNote?: unknown };
  return { ...view, again, late, after: viewers(sessionId, true), events, reader: reader.value, saved: spoken.join("\n"), learned: learned.mock.calls.map(([t]) => t.agentResponse).join("\n"), end: rows.at(-1)!, reopened };
}

/** The three copies hold `words`, and nothing the app wrote is kept as the model's. */
function holds(t: Awaited<ReturnType<typeof turn>>, words: string) {
  const want = words.split(" ");
  expect({ page: wordsOf(t.page()), phone: wordsOf(t.phone()), reader: wordsOf(t.reader), saved: wordsOf(t.saved) }).toEqual({ page: want, phone: want, reader: want, saved: want });
  expect(t.saved).not.toMatch(/I stopped here|Checkpoint saved|Error:/);
  expect(t.learned).not.toMatch(/I stopped here|Checkpoint saved|Error:/);
  expect(wordsOf(t.learned)).toEqual(want);
}

beforeEach(() => { activeChats.clear(); clients.clear(); });
afterEach(async () => {
  await awaitIdle(3_000).catch(() => undefined);
  resetScheduler(); resetCanonicalRuntime(); resetBus();
});

describe("the words shown of a turn are the words saved of it", () => {
  it("a finished turn", async () => {
    holds(await turn([step("w1 w2"), last("w3 w4")]), "w1 w2 w3 w4");
  });

  it("Stop in a later step", async () => {
    const t = await turn([step("w1 w2"), hangs("w3 w4")], { stopWhenShown: "w4" });
    holds(t, "w1 w2 w3 w4");
    expect(t.end._interrupted).toBe(true);
    // The owner stopped it: there is no limit to name when the chat is opened again.
    expect(t.reopened()).not.toHaveProperty("_stopNote");
  });

  it.each([
    ["the first step", [hangs("w1 w2")], "w1 w2"],
    ["a later step", [step("w1 w2"), hangs("w3 w4")], "w1 w2 w3 w4"],
    ["a later step, after an error the turn got past", [step("w1"), throws("w8", dropped()), step("w2"), hangs("w3 w4")], "w1 w2 w3 w4"],
  ])("the time limit in %s", async (_name, script, words) => {
    const t = await turn(script, { limitMs: 2_500, linkWhenShown: words.split(" ").at(-1) });
    t.after.link();
    holds(t, words);
    // The page says it once, in the notice, whenever it linked. A reader that draws
    // no notice still has the app's line, at the end of the reply it is about.
    const line = /I stopped here after .* the time limit for a single request\..*Time limit per request\.$/;
    expect(t.reader).toMatch(line);
    for (const [device, view] of Object.entries({ live: t, relinked: t.again, late: t.late, after: t.after })) {
      expect([device, view.page()]).toEqual([device, t.page()]);
      expect(view.page(), device).not.toContain("I stopped here");
      expect(view.pageStopNote(), device).toEqual(t.pageStopNote());
      expect(view.phoneBlocks().at(-1)!.at(-1), device).toMatch(line);
    }
    // A limit stops a turn; it did not fail on the error before it.
    expect(t.end._interrupted).toBe(true);
    // Why it stopped is saved with it: the chat opened again draws the notice the
    // page drew, not a turn that reads as stopped by hand.
    expect(t.pageStopNote()).toMatchObject({ reason: expect.stringContaining("time limit for one request reached"), firedBy: "wall-clock" });
    expect(t.reopened()).toMatchObject({ _turnEnd: "stopped", _stopNote: t.pageStopNote() });
    if (!t.page().includes("Error:")) expect(paragraphs(t.reopened().content)).toEqual(paragraphs(t.page()));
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

describe("a device that links in the middle of a turn shows what one that watched it all does", () => {
  const retried = () => [step("w1 w2"), throws("w8 w9", dropped()), step("w3"), step("w4"), throws("w7", dropped()), last("w5 w6")];

  it.each([
    ["before the first error", "w2"],
    ["after an error the turn got past", "w4"],
    ["after two", "w6"],
  ])("%s", async (_name, linkWhenShown) => {
    const t = await turn(retried(), { linkWhenShown });
    holds(t, "w1 w2 w3 w4 w5 w6");
    expect(t.phoneReplies()).toEqual(["w1 w2 tool", "w3 tool w4 tool", "w5 w6"]);
    for (const device of [t.again, t.late]) {
      expect(device.phoneReplies().map(wordsOf)).toEqual(t.phoneReplies().map(wordsOf));
      expect(linesOf(device.page())).toEqual(linesOf(t.page()));
      expect(device.pageOrder()).toEqual(t.pageOrder());
    }
    expect(t.late.phoneReplies()).toEqual(t.phoneReplies());
  });

  it("and after the turn is over", async () => {
    const t = await turn(retried());
    t.late.link();
    expect(t.late.phoneReplies()).toEqual(t.phoneReplies());
    expect(linesOf(t.late.page())).toEqual(linesOf(t.page()));
  });
});

describe("the last pass over a reply cleans what each reader holds of it", () => {
  it.each([
    ["with no error", [step("w1"), last("w2 <think>w9</think> w3")], ["w1 tool w2 w3"]],
    ["after an error the turn got past", [step("w1"), throws("w8", dropped()), last("w2 <think>w9</think> w3")], ["w1 tool", "w2 w3"]],
    ["in the part before an error", [step("w1 <think>w9</think> w2"), throws("w8", dropped()), last("w3")], ["w1 w2 tool", "w3"]],
  ])("%s", async (_name, script, replies) => {
    const t = await turn(script);
    holds(t, replies.join(" ").replaceAll("tool ", "").replaceAll(" tool", ""));
    expect(t.phoneReplies()).toEqual(replies);
    t.late.link();
    expect(t.late.phoneReplies()).toEqual(replies);
    expect(linesOf(t.late.page())).toEqual(linesOf(t.page()));
  });
});

// Exact text, paragraph breaks included: words alone do not show two steps run together.
describe("a reply cleaned as it closes reads the same on every device", () => {
  /** A step that says `text` in one piece and reads a file. */
  const says = (text: string): TurnPlan => {
    const plan = step("x");
    const call = { toolCallId: `c${seq}`, tool: "read", args: { path: `f${seq}` } };
    return { ...plan, reports: [{ delayMs: 1, report: { kind: "stream_chunk", body: { delta: text } } }, { report: { kind: "message_finalized", message: { messageId: `m-${seq}`, role: "assistant", content: { text, toolCalls: [call] } } } }, { report: { kind: "tool_call_requested", call } }] };
  };
  const closes = (text: string): TurnPlan => ({ reports: [{ delayMs: 1, report: { kind: "stream_chunk", body: { delta: text } } }, row(text)], result: ends("done") });
  const RETRY = "\n\nError: adapter_retry: socket hang up — retrying (1/2)\n\n";
  const TAG = "<think>x</think>";

  it.each<[string, () => TurnPlan[], string, string, string[][]]>([
    ["in the first step", () => [says(`One ${TAG}w1.`), closes("Two w2.")], "w2",
      "One w1.\n\nTwo w2.", [["One w1.\n\nTwo w2.", "tool"]]],
    ["in a middle step", () => [says("One w1."), says(`Two ${TAG}w2.`), closes("Three w3.")], "w2",
      "One w1.\n\nTwo w2.\n\nThree w3.", [["One w1.", "tool", "Two w2.\n\nThree w3.", "tool"]]],
    ["in the last step", () => [says("One w1."), says("Two w2."), closes(`Three ${TAG}w3.`)], "w2",
      "One w1.\n\nTwo w2.\n\nThree w3.", [["One w1.", "tool", "Two w2.", "tool", "Three w3."]]],
    ["in two steps", () => [says("One w1."), says(`Two ${TAG}w2.`), says(`Three ${TAG}w3.`), closes("Four w4.")], "w3",
      "One w1.\n\nTwo w2.\n\nThree w3.\n\nFour w4.", [["One w1.", "tool", "Two w2.\n\nThree w3.\n\nFour w4.", "tool", "tool"]]],
    ["in a step before an error", () => [says(`One ${TAG}w1.`), says("Two w2."), throws("w8", dropped()), closes("Three w3.")], "w3",
      `One w1.\n\nTwo w2.${RETRY}Three w3.`, [["One w1.\n\nTwo w2.", "tool", "tool"], ["Three w3."]]],
    ["in a step after an error", () => [says("One w1."), throws("w8", dropped()), says(`Two ${TAG}w2.`), closes("Three w3.")], "w2",
      `One w1.${RETRY}Two w2.\n\nThree w3.`, [["One w1.", "tool"], ["Two w2.\n\nThree w3.", "tool"]]],
    ["with nothing to clean", () => [says("One w1."), says("Two w2."), throws("w8", dropped()), says("Three w3."), closes("Four w4.")], "w3",
      `One w1.\n\nTwo w2.${RETRY}Three w3.\n\nFour w4.`, [["One w1.", "tool", "Two w2.", "tool"], ["Three w3.", "tool", "Four w4."]]],
  ])("a tag %s", async (_name, script, linkWhenShown, page, phone) => {
    const t = await turn(script(), { linkWhenShown });
    t.after.link();
    expect(t.reader).toBe(page.replace(RETRY, "\n\n"));
    for (const [device, view] of Object.entries({ live: t, relinked: t.again, late: t.late, after: t.after })) {
      expect([device, view.page()]).toEqual([device, page]);
      // Which calls a relinked phone lists in a reply that was already over is its own to tidy.
      const text = (replies: string[][]) => replies.map((r) => r.filter((b) => b !== "tool"));
      expect([device, text(view.phoneBlocks())]).toEqual([device, text(phone)]);
      if (device !== "relinked") expect([device, view.phoneBlocks()]).toEqual([device, phone]);
    }
  });

  it.each<[string, { limitMs?: number; stopWhenShown?: string; stopButton?: true }]>([
    ["the time limit", { limitMs: 1_500 }],
    ["the Stop button", { stopWhenShown: "w3", stopButton: true }],
  ])("ended by %s", async (_name, how) => {
    const cut: TurnPlan = { ...hangs("x"), reports: [{ delayMs: 1, report: { kind: "stream_chunk", body: { delta: `Two ${TAG}w2 w3.` } } }, hangs("x").reports.at(-1)!] };
    const t = await turn([says("One w1."), cut], how);
    t.after.link();
    for (const view of [t, t.after]) {
      expect(view.phoneBlocks()).toHaveLength(1);
      expect(view.phoneBlocks()[0]).toEqual(["One w1.", "tool", expect.stringMatching(/^Two w2 w3\.(\n\nI stopped here.*)?$/)]);
      if (how.limitMs) {
        expect(view.phoneBlocks()[0][2]).toContain("I stopped here");
        expect(view.page()).toBe("One w1.\n\nTwo w2 w3.");
      }
      expect(view.page()).toMatch(/^One w1\.\n\nTwo w2 w3\./);
      expect(view.page()).toBe(t.page());
    }
  });

  it("both lines of two tries in a row stay, on every device", async () => {
    const t = await turn([says("One w1."), throws("w8", dropped()), throws("w9", dropped()), closes("Two w2.")], { linkWhenShown: "w2" });
    const page = `One w1.${RETRY}${RETRY.replace("1/2", "2/2").trimStart()}Two w2.`;
    for (const view of [t, t.again, t.late]) expect(view.page()).toBe(page);
  });
});

// The words before a call the runtime could not read are kept only if the adapter
// hands them over with the error, so every provider is listed with the adapter that
// serves it and that adapter is run for real over a provider that fails that way.
describe("words said before a tool call that could not be read", () => {
  type Site = "anthropic" | "codex" | "gemini" | "openai-compat" | "ollama";
  const SITES: Record<ProviderId, Site[]> = {
    anthropic: ["anthropic"], "anthropic-api": ["anthropic"], codex: ["codex"], gemini: ["gemini"], xai: ["openai-compat"],
    // A local Ollama is spoken to over its own API, everything else here over the shared one.
    openai: ["openai-compat"], local: ["openai-compat", "ollama"], "ollama-cloud": ["openai-compat"], custom: ["openai-compat"],
  };
  const UNREAD = "failed to parse tool call: XML syntax error on line 4: element <function> closed by </parameter>";

  /** Says "w1 w2" and fails on the call, then answers "w3". */
  function transport() {
    let calls = 0;
    return {
      async *stream() {
        calls += 1;
        yield { type: "text", delta: calls === 1 ? "w1 " : "w3 " };
        if (calls === 1) {
          yield { type: "text", delta: "w2 " };
          yield { type: "error", code: "transport_error", message: UNREAD, retryable: false };
        }
        yield { type: "done", stopReason: "end_turn" };
      },
    } as never;
  }
  /** The same over HTTP. `asked`: the paths the adapter sent its requests to. */
  function served(asked: string[]) {
    vi.stubGlobal("fetch", vi.fn(async (target: unknown) => {
      const { pathname } = new URL(typeof target === "string" ? target : target instanceof URL ? target.href : (target as Request).url);
      const native = pathname.endsWith("/api/chat");
      if (!native && !pathname.endsWith("/chat/completions")) throw new Error("offline");
      asked.push(pathname);
      const words = asked.length === 1 ? ["w1 ", "w2 "] : ["w3 "];
      const lines = words.map((content) => (native ? { message: { role: "assistant", content }, done: false } : { id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content }, finish_reason: null }] }) as object);
      if (asked.length === 1) lines.push({ error: native ? UNREAD : { message: UNREAD } });
      else lines.push(native ? { message: { role: "assistant", content: "" }, done: true, done_reason: "stop" } : { id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      const body = lines.map((l) => (native ? `${JSON.stringify(l)}\n` : `data: ${JSON.stringify(l)}\n\n`)).join("");
      return new Response(body, { status: 200, headers: { "content-type": native ? "application/x-ndjson" : "text/event-stream" } });
    }));
  }
  const ADAPTERS: Record<Site, () => Adapter> = {
    anthropic: () => new AnthropicAdapter({ transport: transport(), model: "claude-opus-5-5", systemPrompt: "s" }),
    codex: () => new CodexAdapter({ transport: transport(), model: "gpt-5.5", systemPrompt: "s" }),
    gemini: () => new GeminiNativeAdapter({ transport: transport(), model: "gemini-3-pro", apiKey: "k", systemPrompt: "s" }),
    "openai-compat": () => createOpenAICompatAdapter({ model: "grok-4.7", baseURL: "https://api.x.ai/v1", apiKey: "k", systemPrompt: "s" }),
    ollama: () => createOpenAICompatAdapter({ model: "qwen3:8b", baseURL: "http://127.0.0.1:11434/v1", apiKey: "k", systemPrompt: "s" }),
  };
  afterEach(() => vi.unstubAllGlobals());

  it("has an adapter listed for every provider", () => {
    expect(Object.keys(SITES).sort()).toEqual([...PROVIDER_IDS].sort());
    expect([...new Set(Object.values(SITES).flat())].sort()).toEqual(Object.keys(ADAPTERS).sort());
  });

  it.each(Object.keys(ADAPTERS) as Site[])("are kept, and the turn goes on: %s", async (site) => {
    const asked: string[] = [];
    served(asked);
    const t = await turn([], { adapter: ADAPTERS[site](), linkWhenShown: "w3" });
    holds(t, "w1 w2 w3");
    expect(t.events.filter((e) => e.type === "error")).toHaveLength(1);
    expect(t.end._error).toBeUndefined();
    expect(t.phoneReplies()).toEqual(["w1 w2", "w3"]);
    expect(t.late.phoneReplies()).toEqual(t.phoneReplies());
    if (site === "ollama") expect(asked.filter((path) => path === "/api/chat")).toHaveLength(2);
  });
});
