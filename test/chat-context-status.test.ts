// GET /api/sessions/<id>/context answers what the desktop's gauge shows, from
// real chat turns run through the real runner (only the model is scripted), the
// real session store and the real compact route.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { Adapter } from "../src/canonical-loop/adapter-contract.js";
import type { CanonicalChatContext } from "../src/canonical-loop/chat-runner.js";
import type { ServerContext } from "../src/server-context.js";
import type { ServerEvent, Session, ToolDefinition } from "../src/types.js";

const script = vi.hoisted(() => ({ adapter: null as null | (() => unknown), summarized: 0 }));
const broadcastAll = vi.hoisted(() => vi.fn());
const windows = vi.hoisted(() => ({ of: 1_000_000 }));
const summarizer = vi.hoisted(() => ({ hold: undefined as undefined | Promise<void> }));

vi.mock("../src/canonical-loop/chat-runner/register-adapter.js", () => ({
  registerAdapterForChat: async (opId: string) => {
    const { registerAdapterForOp } = await import("../src/canonical-loop/runtime.js");
    registerAdapterForOp(opId, script.adapter as () => Adapter);
  },
}));
vi.mock("../src/context-manager/compaction.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/context-manager/compaction.js")>()),
  summarizeOldMessages: async () => { script.summarized++; await summarizer.hold; return "what was said"; },
}));
vi.mock("../src/chat-ws/broadcast.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/chat-ws/broadcast.js")>()),
  broadcastAll,
}));
vi.mock("../src/context-manager/model-windows.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../src/context-manager/model-windows.js")>();
  return {
    ...mod,
    resolveContextWindow: (model: string) =>
      model === "cold-floor:1b" ? { tokens: 8_192, provenance: "floor" as const } : mod.resolveContextWindow(model),
    lookupContextWindow: (model: string) => (model === "resized:1b" ? windows.of : mod.lookupContextWindow(model)),
  };
});

import { runChatViaCanonical } from "../src/canonical-loop/chat-runner.js";
import { keepSessionContextReading, recordSessionContextReading, resetSessionContextReadings, sessionContextReading } from "../src/canonical-loop/session-context-reading.js";
import { resetSessionBaselines } from "../src/canonical-loop/session-baseline.js";
import { recalledContextText } from "../src/canonical-loop/chat-runner/local-prompt-split.js";
import { markHarnessRow } from "../src/harness-rows.js";
import { ANTHROPIC_ADAPTER_NAME } from "../src/canonical-loop/adapters/anthropic/types.js";
import { applyCheckpoint, checkpointedHistory } from "../src/context-manager/checkpoint-history.js";
import { effectiveContextWindow } from "../src/context-manager/effective-window.js";
import { PROVIDER_IDS, type ProviderId } from "../src/providers/provider-ids.js";
import { nothingOlder } from "../src/session/compact-refusal.js";
import type { Op } from "../src/ops/types.js";
import { getLaxDir } from "../src/lax-data-dir.js";
import { SessionStore } from "../src/memory/session-store.js";
import { renderPromptSection, type RenderedPromptSection } from "../src/context/system-prompt-builder.js";
import { createPromptTelemetry } from "../src/prompt-telemetry.js";
import { handleRetractRoute } from "../src/routes/chat/retract-route.js";
import { handleCompactRoute } from "../src/routes/chat/compact-route.js";
import { emitContextStatus } from "../src/routes/chat/run-chat-turn/prepare-and-route.js";
import { handleSessionRoutes } from "../src/routes/sessions.js";
import { holdTurnsDuring } from "../src/session/compaction-hold.js";
import { markSessionPrivate } from "../src/session/private-session.js";
import { eraseChat } from "../src/session/remove.js";
import { sessionModelPins } from "../src/session/model-pin.js";
import { acquireTurn, releaseTurn } from "../src/session/turn-lock.js";
import { FakeAdapter, scriptTurn } from "./canonical-loop/fake-adapter.js";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";

const MODEL = "claude-opus-5-5";
/** Nobody is signed in here (test/plan-usage.test.ts has the rest). */
const SIGNED_OUT = { provider: "anthropic", label: "Anthropic Claude", state: "none", windows: [], note: "Not signed in to Claude." };
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const MODELS: Record<ProviderId, string> = {
  anthropic: MODEL, "anthropic-api": MODEL, codex: "gpt-6.2-sol", openai: "gpt-6.2-sol", xai: "grok-4.7",
  gemini: "gemini-4-carbon", "ollama-cloud": "gpt-oss-120b", local: "qwen3.8:27b-172k", custom: "grok-4.7",
};
let n = 0;
let id: string;
let dir: string;
let store: SessionStore;
let ctx: ServerContext;

beforeEach(() => {
  id = `chat-ctx-${++n}`;
  dir = mkdtempSync(join(tmpdir(), "lax-chat-ctx-"));
  store = new SessionStore(dir);
  const cache = new Map<string, Session>();
  ctx = {
    sessionStore: store,
    flushSession: async () => {},
    getOrCreateSession: (sid: string) => {
      const s = cache.get(sid) ?? store.load(sid) ?? { id: sid, title: "New Chat", messages: [], createdAt: Date.now(), updatedAt: Date.now() };
      cache.set(sid, s);
      return s;
    },
    config: {},
    secretsStore: { get: () => null, has: () => false },
  } as unknown as ServerContext;
  sessionModelPins().set(id, { provider: "anthropic", model: MODEL });
  resetSessionBaselines();
  broadcastAll.mockClear();
  script.summarized = 0;
});

const talk = (count: number): ChatCompletionMessageParam[] =>
  Array.from({ length: count }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `line ${i} of a talk about the garden` }));

function saved(messages: number): void {
  store.save({ id, title: "Garden", messages: talk(messages), createdAt: 1, updatedAt: 2 } as Session);
}

async function ask(path = `/api/sessions/${id}/context`, method = "GET"): Promise<{ status: number | null; body: Record<string, unknown> }> {
  const out = mockResponse();
  await handleSessionRoutes(method, new URL(`http://127.0.0.1:7007${path}`), mockJsonRequest({}), out.res, ctx, "operator" as never);
  return { status: out.status, body: JSON.parse(out.body) as Record<string, unknown> };
}

async function compact(): Promise<Record<string, unknown>> {
  const out = mockResponse();
  await handleCompactRoute("POST", new URL("http://127.0.0.1:7007/api/compact"), mockJsonRequest({ sessionId: id }), out.res, ctx);
  return JSON.parse(out.body) as Record<string, unknown>;
}

/** What a turn's request is made of beside "go", one tool and a word of prompt. */
interface Made { sections: RenderedPromptSection[]; connected: string[]; history: ChatCompletionMessageParam[]; message: string; tool: ToolDefinition }

/** Run one real chat turn whose rounds count these prompts; what the gauge was told. */
async function turn(prompts: number[], model = MODEL, provider = "anthropic", made: Partial<Made> = {}): Promise<ServerEvent[]> {
  const look = made.tool?.name ?? "look";
  const plans = prompts.map((tokens, i) => {
    const last = i === prompts.length - 1;
    const plan = scriptTurn(last ? { text: "done", terminal: "done" } : { toolCalls: [{ toolCallId: `c${n}-${i}`, tool: look, args: { i } }] });
    // The row a real adapter gives a round that called a tool.
    if (!last) plan.reports.push({ report: { kind: "message_finalized", message: { messageId: `calls-${id}-${n}-${i}-${prompts.join("-")}`, role: "assistant", content: { text: "", toolCalls: [{ id: `c${n}-${i}`, name: look, arguments: JSON.stringify({ i }) }] } } } });
    plan.result.providerState = {
      adapterName: ANTHROPIC_ADAPTER_NAME, adapterVersion: "1", viewCompacted: false,
      providerPayload: { model, usageInputTokens: 10, cacheReadTokens: tokens - 10, cacheCreateTokens: 0, usageOutputTokens: 5 },
    };
    return plan;
  });
  script.adapter = () => new FakeAdapter({ script: plans, name: ANTHROPIC_ADAPTER_NAME, version: "1" });
  const tools = [
    made.tool ?? { name: "look", description: "look", parameters: { type: "object", properties: {} }, execute: async () => ({ content: "ok" }) },
    ...(made.connected ?? []).map((name) => ({ name, description: "of a server ".repeat(40), parameters: { type: "object", properties: {} }, execute: async () => ({ content: "ok" }) })),
  ];
  const sections = made.sections ?? [renderPromptSection({ id: "s", label: "S", type: "static", policy: "required", spentOn: "system_prompt", text: "system" })];
  const text = sections.map((s) => s.text).join("");
  const events: ServerEvent[] = [];
  for await (const ev of runChatViaCanonical({
    message: made.message ?? "go", sessionId: id, tools, security: { evaluate: () => ({ allowed: true }) } as never,
    prepared: {
      provider, apiKey: "t", model, systemPrompt: text, tools, cleanHistory: made.history ?? [], images: [], temperature: 0, maxIterations: 5, reasoningEffort: "medium",
      renderedPromptSections: sections, localModelCapabilityProfile: null, authSource: "oauth",
      promptTelemetry: createPromptTelemetry({ profile: "full", provider: provider as never, model, prompt: text, tools, allToolCount: tools.length, historyMessageCount: 0, sections: sections.map((s) => s.measurement) }),
    },
  } as unknown as CanonicalChatContext)) events.push(ev);
  return events.filter((e) => e.type === "context_status");
}

const numbers = (o: unknown) => {
  const { percentage, level, usedTokens, maxTokens } = o as Record<string, unknown>;
  return { percentage, level, usedTokens, maxTokens };
};

describe("GET /api/sessions/<id>/context", () => {
  it("answers the last round the desktop's gauge was told, in the agreed shape", async () => {
    saved(12);
    const gauge = await turn([90_000, 121_000]);
    expect(gauge.map((e) => (e as { usedTokens: number }).usedTokens)).toEqual([90_000, 121_000]);
    const { status, body } = await ask();
    expect(status).toBe(200);
    expect(body).toEqual({ known: true, planUsage: SIGNED_OUT, ...numbers(gauge.at(-1)), breakdown: expect.any(Array), model: MODEL, turnRunning: false, compacting: false, canCompact: true });
  });

  it("is not known before anything was measured, and still says whether it can be compacted", async () => {
    saved(4);
    expect(await ask()).toEqual({ status: 200, body: { known: false, planUsage: SIGNED_OUT, model: MODEL, turnRunning: false, compacting: false, canCompact: false, reason: "Only 4 messages (need 10+)" } });
  });

  it("is not known for a model whose window nobody has measured", async () => {
    saved(12);
    sessionModelPins().set(id, { provider: "local", model: "cold-floor:1b" });
    expect(await turn([3_000], "cold-floor:1b", "local")).toEqual([]);
    expect((await ask()).body).toMatchObject({ known: false, model: "cold-floor:1b", canCompact: true });
  });

  it("does not carry a reading over to another model, and has it again on the way back", async () => {
    saved(12);
    await turn([121_000]);
    sessionModelPins().set(id, { provider: "xai", model: "grok-4.7" });
    expect((await ask()).body).toMatchObject({ known: false, model: "grok-4.7" });
    sessionModelPins().set(id, { provider: "anthropic", model: MODEL });
    expect((await ask()).body).toMatchObject({ known: true, usedTokens: 121_000 });
  });

  it("does not carry a reading over to a chat started again under the same id", async () => {
    saved(12);
    await turn([121_000]);
    store.save({ id, title: "Again", messages: talk(12), createdAt: Date.now() + 60_000, updatedAt: Date.now() + 60_000 } as Session);
    expect((await ask()).body.usedTokens).not.toBe(121_000);
  });

  it("after a compact estimates the shorter chat as the gauge does when a turn starts", async () => {
    saved(60);
    await turn([121_000]);
    expect(await compact()).toEqual({ ok: true, compactedAt: expect.any(Number), oldCount: expect.any(Number), recentCount: expect.any(Number) });
    const { body } = await ask();
    const told: ServerEvent[] = [];
    await emitContextStatus(
      { cleanHistory: applyCheckpoint(store.load(id)!.messages, store.load(id)!.compactionCheckpoint), model: MODEL, authSource: "oauth", systemPrompt: "", tools: [] } as never,
      { chatWs: { emit: () => {} } } as never, id, (ev) => { told.push(ev); },
    );
    expect(body.known).toBe(true);
    expect(body.usedTokens).not.toBe(121_000);
    expect(numbers(body)).toEqual(numbers(told[0]));
  });

  describe("after a compact, before any turn ran on the shorter chat", () => {
    const request = (provider: ProviderId, chat: Session) => ({
      cleanHistory: applyCheckpoint(chat.messages, chat.compactionCheckpoint, effectiveContextWindow(MODELS[provider])),
      provider, model: MODELS[provider], authSource: provider === "anthropic-api" ? "secrets-store" : "oauth",
      systemPrompt: "You help with the garden. ".repeat(400), tools: [{ name: "look", description: "look around ".repeat(50) }],
    }) as never;
    /** What the gauge is told as a turn on this chat starts. */
    const startOfTurn = async (provider: ProviderId) => {
      const told: ServerEvent[] = [];
      await emitContextStatus(request(provider, store.load(id)!), { chatWs: { emit: () => {} } } as never, id, (ev) => { told.push(ev); });
      return numbers(told[0]);
    };

    it("lists every provider", () => expect(Object.keys(MODELS).sort()).toEqual([...PROVIDER_IDS].sort()));

    // Claude on the subscription: its requests carry about twice what the
    // strings show, so with no measured round there is no honest figure.
    for (const provider of PROVIDER_IDS.filter((p) => p !== "anthropic")) {
      it(`gives the figure the next turn on ${provider} starts with`, async () => {
        saved(60);
        sessionModelPins().set(id, { provider, model: MODELS[provider] });
        const before = await startOfTurn(provider);
        expect(before.usedTokens).toBeGreaterThan(2_000);
        expect(await compact()).toMatchObject({ ok: true });
        const { body } = await ask();
        expect(body).toMatchObject({ known: true, model: MODELS[provider] });
        expect(numbers(body)).toEqual(await startOfTurn(provider));
        expect(body.usedTokens).toBeLessThan(before.usedTokens as number);
      });
    }

    it("stays unknown for Claude on the subscription with no measured round, and says the rest", async () => {
      saved(60);
      await startOfTurn("anthropic");
      await compact();
      expect((await ask()).body).toEqual({ known: false, planUsage: SIGNED_OUT, model: MODEL, turnRunning: false, compacting: false, canCompact: false, reason: nothingOlder({ summary: "", coversThrough: 1 }) });
    });

    it("is of the model it was estimated for only, and gone with the app", async () => {
      saved(60);
      sessionModelPins().set(id, { provider: "xai", model: "grok-4.7" });
      await startOfTurn("xai");
      expect((await ask()).body).toMatchObject({ known: true });
      sessionModelPins().set(id, { provider: "gemini", model: "gemini-4-carbon" });
      expect((await ask()).body).toMatchObject({ known: false });
      sessionModelPins().set(id, { provider: "xai", model: "grok-4.7" });
      resetSessionBaselines();
      expect((await ask()).body).toMatchObject({ known: false });
    });
  });

  it("measures only the chat's own turns, not a worker that carries its id", async () => {
    saved(12);
    await turn([121_000]);
    recordSessionContextReading({ id: "op_w", type: "agent_spawn", sessionId: id, model: MODEL } as unknown as Op, { promptTokens: 9_000, model: MODEL, transport: "cli" });
    expect((await ask()).body.usedTokens).toBe(121_000);
  });

  it("gives the compact route's own answer: a running turn, a compact already going, too few messages", async () => {
    saved(12);
    const agree = async (reason: string) => {
      expect((await ask()).body).toMatchObject({ canCompact: false, reason });
      expect(await compact()).toEqual({ ok: false, reason });
    };
    acquireTurn(id, new AbortController(), "test");
    try {
      await agree("A turn is running. Compact when it finishes.");
      expect((await ask()).body.turnRunning).toBe(true);
    } finally { releaseTurn(id); }
    let finish!: () => void;
    const held = holdTurnsDuring(id, () => new Promise<void>((r) => { finish = r; }));
    await agree("Already compacting this chat.");
    expect((await ask()).body).toMatchObject({ known: false, compacting: true });
    finish();
    await held;
    expect((await ask()).body).toMatchObject({ canCompact: true, compacting: false });
    expect(script.summarized).toBe(0);
  });

  it("says so while the chat's own turn shortens it, known or not", async () => {
    saved(12);
    const during = async (work: () => Promise<unknown>) => {
      let finish!: () => void;
      summarizer.hold = new Promise<void>((r) => { finish = r; });
      const run = work();
      try {
        await vi.waitFor(() => expect(script.summarized).toBeGreaterThan(0));
        return (await ask()).body;
      } finally {
        finish();
        await run;
        summarizer.hold = undefined;
        script.summarized = 0;
      }
    };
    // Before the turn: the chat is over its budget, so the message's request cuts a checkpoint.
    const cut = () => checkpointedHistory(talk(60), {}, 1_000, { sessionId: id });
    expect(await during(cut)).toMatchObject({ known: false, compacting: true, canCompact: false, reason: "Already compacting this chat." });
    await turn([121_000]);
    expect(await during(cut)).toMatchObject({ known: true, usedTokens: 121_000, compacting: true });
    expect((await ask()).body).toMatchObject({ compacting: false, canCompact: true });
  });

  it("carries how much is left of the plan the chat's model runs on, a chat with nothing in it too", async () => {
    saved(12);
    sessionModelPins().set(id, { provider: "anthropic-api", model: MODEL });
    const planUsage = { provider: "anthropic-api", label: "Anthropic API", state: "none", windows: [], note: expect.stringContaining("billed per use") };
    expect((await ask()).body).toMatchObject({ known: false, planUsage });
    await turn([121_000], MODEL, "anthropic-api");
    expect((await ask()).body).toMatchObject({ known: true, planUsage });
    sessionModelPins().set("chat-new", { provider: "gemini", model: "gemini-4-carbon" });
    expect(await ask("/api/sessions/chat-new/context")).toMatchObject({ status: 404, body: { planUsage: { provider: "gemini", state: "none" } } });
  });

  it("answers 404 for a chat it does not hold and 400 for an id that is none, and makes no chat", async () => {
    expect((await ask("/api/sessions/chat-nobody/context")).status).toBe(404);
    expect((await ask("/api/sessions/..%2Fx/context")).status).toBe(400);
    expect(store.load("chat-nobody")).toBeNull();
    expect(store.list()).toEqual([]);
  });

  it("changes nothing on disk and calls no model", async () => {
    saved(12);
    await turn([121_000]);
    const files = () => (readdirSync(dir, { recursive: true, withFileTypes: true }))
      .filter((f) => f.isFile()).map((f) => [f.name, readFileSync(join(f.parentPath, f.name)).toString("base64")]);
    const before = files();
    script.adapter = () => { throw new Error("no model call"); };
    await ask();
    expect(files()).toEqual(before);
    expect(script.summarized).toBe(0);
    expect(broadcastAll).not.toHaveBeenCalled();
  });
});

describe("the reading after a restart", () => {
  const file = () => join(getLaxDir(), "context-readings.json");
  const kept = () => (existsSync(file()) ? Object.keys((JSON.parse(readFileSync(file(), "utf8")) as { readings: object }).readings) : []);
  /** A turn as the server ends one: measured, its rows in the chat, saved. */
  async function endedTurn(prompts: number[], model = MODEL, provider = "anthropic"): Promise<ServerEvent[]> {
    const gauge = await turn(prompts, model, provider);
    const session = ctx.getOrCreateSession(id);
    session.messages.push({ role: "user", content: "go" }, { role: "assistant", content: "done" });
    keepSessionContextReading(session);
    store.save(session);
    return gauge;
  }
  /** What a server started anew answers. */
  async function askRestarted(): Promise<Record<string, unknown>> {
    resetSessionContextReadings();
    resetSessionBaselines();
    return (await ask()).body;
  }

  it("is the last one, as before it", async () => {
    saved(12);
    const gauge = await endedTurn([90_000, 121_000]);
    expect(await askRestarted()).toEqual({ known: true, planUsage: SIGNED_OUT, ...numbers(gauge.at(-1)), breakdown: expect.any(Array), model: MODEL, turnRunning: false, compacting: false, canCompact: true });
    // A row the app adds later is no other conversation.
    const session = store.load(id)!;
    session.messages.push({ role: "assistant", content: "a worker finished" });
    store.save(session);
    expect(await askRestarted()).toMatchObject({ known: true, usedTokens: 121_000 });
  });

  it("is written once a turn, and not for one that measured nothing", async () => {
    saved(12);
    await turn([90_000, 100_000]);
    expect(kept()).not.toContain(id); // no round writes it
    await endedTurn([121_000]);
    expect(kept()).toContain(id);
    const { mtimeMs } = statSync(file());
    await new Promise((r) => setTimeout(r, 20));
    keepSessionContextReading(ctx.getOrCreateSession(id));
    expect(statSync(file()).mtimeMs).toBe(mtimeMs);
  });

  it("touches nothing of the chat: its log, its time and its stamp are as the save left them", async () => {
    saved(12);
    await turn([121_000]);
    const session = ctx.getOrCreateSession(id);
    store.save(session);
    const before = [store.stampOf(id), store.list()];
    broadcastAll.mockClear();
    keepSessionContextReading(session);
    expect(kept()).toContain(id);
    expect([store.stampOf(id), store.list()]).toEqual(before);
    expect(broadcastAll).not.toHaveBeenCalled();
  });

  it("is sized for the window the chat's model has now, and not shown for another model", async () => {
    saved(12);
    sessionModelPins().set(id, { provider: "ollama", model: "resized:1b" });
    await endedTurn([121_000], "resized:1b", "ollama");
    expect(await askRestarted()).toMatchObject({ known: true, percentage: 12 });
    windows.of = 242_000;
    expect(await askRestarted()).toMatchObject({ known: true, usedTokens: 121_000, percentage: 50 });
    sessionModelPins().set(id, { provider: "xai", model: "grok-4.7" });
    expect(await askRestarted()).toMatchObject({ known: false });
  });

  it("goes when the chat is compacted, taken back, erased or started over", async () => {
    saved(60);
    await endedTurn([121_000]);
    await compact();
    expect(kept()).not.toContain(id);
    await endedTurn([122_000]);
    const out = mockResponse();
    await handleRetractRoute("POST", new URL("http://127.0.0.1:7007/api/retract"), mockJsonRequest({ sessionId: id }), out.res, ctx);
    expect(JSON.parse(out.body)).toMatchObject({ ok: true });
    expect(kept()).not.toContain(id);
    expect(await askRestarted()).toMatchObject({ known: false });
    const deps = { dataDir: dir, sessionStore: store, memoryIndex: { forgetChunksAtPath: () => {}, maintenanceDb: () => ({}) }, flushSession: async () => {}, dropSession: () => {} } as never;
    await endedTurn([123_000]);
    await eraseChat(deps, id);
    expect(kept()).not.toContain(id);
  });

  it("is not shown for a history cut or rewritten under it by anyone", async () => {
    saved(12);
    await endedTurn([121_000]);
    const session = store.load(id)!;
    const all = session.messages;
    session.messages = all.slice(0, -2);
    store.save(session);
    // While the app runs, an estimate may stand in for it.
    expect((await ask()).body.usedTokens).not.toBe(121_000);
    expect(await askRestarted()).toMatchObject({ known: false });
    session.messages = [...all.slice(0, -2), { role: "user", content: "other" }, { role: "assistant", content: "words" }];
    store.save(session);
    expect(await askRestarted()).toMatchObject({ known: false });
    session.messages = all;
    session.compactionCheckpoint = { summary: "s", coversThrough: 4 };
    store.save(session);
    expect(await askRestarted()).toMatchObject({ known: false });
  });

  it("is not kept on disk for a private chat, which has it until the app ends", async () => {
    saved(12);
    markSessionPrivate(id);
    await endedTurn([121_000]);
    expect(kept()).not.toContain(id);
    expect(sessionContextReading(id)).toMatchObject({ promptTokens: 121_000 });
  });

  it("is unknown with no file, one that cannot be read, or an entry that is none", async () => {
    saved(12);
    await endedTurn([121_000]);
    const good = JSON.parse(readFileSync(file(), "utf8")) as { readings: Record<string, object> };
    for (const text of ["{ not json", JSON.stringify({ readings: { [id]: { ...good.readings[id], promptTokens: "121000" } } }), JSON.stringify({ readings: { [id]: 7 } })]) {
      writeFileSync(file(), text);
      expect(await askRestarted()).toMatchObject({ known: false });
    }
    rmSync(file());
    expect(await askRestarted()).toMatchObject({ known: false });
  });
});

describe("what the context is spent on", () => {
  type Part = { id: string; label: string; tokens: number };
  const section = (sid: string, spentOn: RenderedPromptSection["measurement"]["spentOn"], text: string) =>
    renderPromptSection({ id: sid, label: sid, type: "dynamic", policy: "required", spentOn: spentOn!, text });
  /** A request with something of every part. */
  const everything = (): Partial<Made> => ({
    sections: [
      section("core-identity", "system_prompt", "Help with the garden. ".repeat(300)),
      section("context-block", "memory", "The owner grows roses. ".repeat(120)),
      section("system-history", "summary", "Earlier they spoke of the soil. ".repeat(60)),
      section("learned-protocol", "skills", "Load the pruning workflow. ".repeat(30)),
    ],
    connected: ["mcp_garden_water"],
    history: [
      ...talk(12),
      { role: "user", content: "look at it" },
      { role: "assistant", content: "", tool_calls: [{ id: "h1", type: "function", function: { name: "look", arguments: "{\"at\":\"roses\"}" } }] },
      { role: "tool", tool_call_id: "h1", content: "a long look at the garden ".repeat(200) },
      { role: "assistant", content: "It is green." },
    ],
  });
  const parts = async (path?: string) => (await ask(path)).body.breakdown as Part[] | undefined;
  const sum = (rows: Array<{ tokens: number }>) => rows.reduce((t, r) => t + r.tokens, 0);
  const of = (rows: Part[] | undefined, pid: string) => rows?.find((r) => r.id === pid)?.tokens ?? 0;
  const LABELS = {
    messages: "Messages", tool_results: "Tool results", system_prompt: "Instructions", tools: "Built-in tools",
    connected_tools: "Connected tools", memory: "Memory", skills: "Skills", summary: "Summary of older messages",
  };

  it("lists every provider", () => expect(Object.keys(MODELS).sort()).toEqual([...PROVIDER_IDS].sort()));

  for (const provider of PROVIDER_IDS) {
    it(`adds up to what ${provider} counted, largest first, every part named`, async () => {
      saved(12);
      sessionModelPins().set(id, { provider, model: MODELS[provider] });
      await turn([20_011, 24_683], MODELS[provider], provider, everything());
      const { body } = await ask();
      const rows = body.breakdown as Part[];
      expect(body.usedTokens).toBe(24_683);
      expect(sum(rows)).toBe(24_683);
      expect(rows.map((r) => r.tokens)).toEqual(rows.map((r) => r.tokens).sort((a, b) => b - a));
      expect(rows.every((r) => Number.isInteger(r.tokens) && r.tokens > 0)).toBe(true);
      expect(Object.fromEntries(rows.map((r) => [r.id, r.label]))).toEqual(LABELS);
      // Of ~6,600 characters of instructions and ~5,200 of tool result.
      expect(of(rows, "system_prompt") / of(rows, "tool_results")).toBeCloseTo(6_600 / 5_200, 0);
      expect(body).not.toHaveProperty("detail");
    });
  }

  it("leaves out what the request had none of", async () => {
    saved(12);
    await turn([9_000]);
    expect((await parts())!.map((r) => r.id).sort()).toEqual(["messages", "system_prompt", "tools"]);
  });

  it("is of the round the figure is of: a tool's result counts from the round that was sent it", async () => {
    saved(12);
    await turn([9_000]);
    expect(of(await parts(), "tool_results")).toBe(0);
    await turn([9_000, 12_000]);
    expect(of(await parts(), "tool_results")).toBeGreaterThan(100);
  });

  it("counts the pictures a tool returned as that tool's, each one", async () => {
    saved(2);
    const execute = async () => ({ content: "shot", _image: { mime: "image/png", b64: PIXEL } }) as never;
    const tool: ToolDefinition = { name: "screen_capture", description: "shot", parameters: { type: "object", properties: {} }, execute };
    const shown = async (rounds: number[]) => {
      await turn(rounds, MODEL, "anthropic", { tool });
      const rows = await parts();
      return of(rows, "tool_results") / of(rows, "system_prompt");
    };
    const one = await shown([9_000, 12_000]);
    expect(one).toBeGreaterThan(500); // a picture, against the one word of prompt
    expect(await shown([9_000, 12_000, 15_000]) / one).toBeCloseTo(2, 0);
  });

  it("counts recalled memory once, though it rides a row of the conversation", async () => {
    saved(12);
    const recalled = "They planted a cherry tree in the spring. ".repeat(100);
    await turn([9_000], MODEL, "anthropic", { sections: [section("core-identity", "system_prompt", "x".repeat(700)), section("relevant-memories", "memory", recalled)] });
    const rows = await parts();
    expect(of(rows, "memory")).toBeGreaterThan(6_000);
    expect(of(rows, "messages")).toBeLessThan(500);
  });

  it("counts what was recalled for earlier messages as memory too, wherever the row stands", async () => {
    saved(12);
    const recalled = (i: number) => markHarnessRow({ role: "user", content: recalledContextText(`They planted tree ${i}. `.repeat(100))! }, "recall");
    const photo = { role: "user", content: "see", images: [{ name: "a.png", url: `data:image/png;base64,${PIXEL}` }] } as ChatCompletionMessageParam;
    const history = [talk(1)[0], recalled(1), talk(2)[1], photo, recalled(2), talk(2)[1]];
    const sections = [section("core-identity", "system_prompt", "x".repeat(7_000)), section("relevant-memories", "memory", "They planted a cherry tree. ".repeat(100))];
    await turn([9_000], MODEL, "anthropic", { sections, history });
    const { body } = await ask(`/api/sessions/${id}/context?detail=1`);
    const rows = body.breakdown as Part[];
    expect(sum(rows)).toBe(9_000);
    // Three rows of ~2,400 characters, their frames with them, against 7,000 of instructions.
    expect(of(rows, "memory") / of(rows, "system_prompt")).toBeGreaterThan(1);
    // One picture (~1,500) and a few words, against 2,000.
    expect(of(rows, "messages") / of(rows, "system_prompt")).toBeLessThan(0.85);
    // What the owner said: the line, the photo and "go".
    expect((body.detail as { messages: Array<Part & { count: number }> }).messages.find((r) => r.id === "user")!.count).toBe(3);
  });

  it("counts the memory that was sent: the block the chat began with, and the lines gained since", async () => {
    saved(12);
    const block = "The owner grows roses.\n".repeat(120);
    const memoryOf = async (context: string) => {
      await turn([9_000], MODELS.local, "local", { sections: [section("core-identity", "system_prompt", "x".repeat(3_500)), section("context-block", "memory", context)] });
      const rows = await parts();
      return of(rows, "memory") / of(rows, "system_prompt");
    };
    sessionModelPins().set(id, { provider: "local", model: MODELS.local });
    const first = await memoryOf(block);
    expect(first).toBeCloseTo(block.length / 3_500, 1);
    // Memory now builds a short block: the head still holds the first one.
    expect(await memoryOf("The owner grows roses.")).toBeCloseTo(first, 2);
    const gained = "They planted a cherry tree. ".repeat(60);
    expect(await memoryOf(gained) - first).toBeGreaterThan(gained.length / 3_500 - 0.05);
  });

  it("splits the conversation finer for the desktop, each split adding up to its part", async () => {
    saved(12);
    await turn([20_011, 24_683], MODEL, "anthropic", everything());
    const { body } = await ask(`/api/sessions/${id}/context?detail=1`);
    const rows = body.breakdown as Part[];
    const detail = body.detail as { messages: Array<Part & { count: number }>; tool_results: Array<Part & { count: number }> };
    expect(sum(detail.messages)).toBe(of(rows, "messages"));
    expect(detail.messages.map((r) => [r.id, r.count]).sort()).toEqual([["replies", 7], ["tool_calls", 2], ["user", 8]]);
    expect(detail.tool_results).toEqual([{ id: "look", label: "look", tokens: of(rows, "tool_results"), count: 2 }]);
  });

  /** A turn as the server ends one, then the app starts again. */
  const restarted = async () => {
    const session = ctx.getOrCreateSession(id);
    session.messages.push(
      { role: "user", content: "go" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "look", arguments: "{}" } }] } as ChatCompletionMessageParam,
      { role: "tool", tool_call_id: "c1", content: "a long look" },
      { role: "assistant", content: "done" },
    );
    keepSessionContextReading(session);
    store.save(session);
    resetSessionContextReadings();
    resetSessionBaselines();
  };
  const file = () => join(getLaxDir(), "context-readings.json");

  it("is there after a restart as before it, and keeps counts only", async () => {
    store.save({ id, title: "Garden", messages: everything().history!, createdAt: 1, updatedAt: 2 } as Session);
    await turn([20_011, 24_683], MODEL, "anthropic", everything());
    const path = `/api/sessions/${id}/context?detail=1`;
    const { breakdown, detail } = (await ask(path)).body;
    await restarted();
    expect((await ask(path)).body).toMatchObject({ breakdown, detail });
    const kept = JSON.stringify((JSON.parse(readFileSync(file(), "utf8")) as { readings: Record<string, object> }).readings[id]);
    for (const word of ["look", "garden", "mcp_"]) expect(kept).not.toContain(word);
  });

  it("has none for a reading kept before parts were, or one whose parts cannot be read", async () => {
    saved(12);
    await turn([24_683], MODEL, "anthropic", everything());
    await restarted();
    const all = JSON.parse(readFileSync(file(), "utf8")) as { readings: Record<string, Record<string, unknown>> };
    for (const spend of [undefined, 7, { parts: { messages: "9" }, messages: {} }, { parts: { messages: -9 }, messages: {} }, { parts: {} }]) {
      writeFileSync(file(), JSON.stringify({ readings: { [id]: { ...all.readings[id], spend } } }));
      resetSessionContextReadings();
      const { body } = await ask();
      expect(body).toMatchObject({ known: true, usedTokens: 24_683 });
      expect(body).not.toHaveProperty("breakdown");
    }
  });

  it("goes with the reading: another model, a compact and its estimate, a private chat's restart", async () => {
    saved(60);
    await turn([24_683], MODEL, "anthropic", everything());
    sessionModelPins().set(id, { provider: "xai", model: "grok-4.7" });
    expect(await parts()).toBeUndefined();
    sessionModelPins().set(id, { provider: "anthropic", model: MODEL });
    expect(await parts()).toBeDefined();
    await compact();
    expect((await ask()).body.known).toBe(true);
    expect(await parts()).toBeUndefined();
    markSessionPrivate(id);
    await turn([24_683], MODEL, "anthropic", everything());
    expect(await parts()).toBeDefined();
    await restarted();
    expect(await parts()).toBeUndefined();
  });
});

describe("a compact asked for elsewhere", () => {
  it("tells every open tab which chat and how much, and nothing when it did not compact", async () => {
    saved(4);
    await compact();
    expect(broadcastAll).not.toHaveBeenCalled();
    saved(60);
    ctx.getOrCreateSession(id).messages = talk(60);
    const { ok, ...counts } = await compact();
    expect(ok).toBe(true);
    expect(broadcastAll.mock.calls).toEqual([[{ type: "chat_compacted", sessionId: id, ...counts }]]);
  });
});
