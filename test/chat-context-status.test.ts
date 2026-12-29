// GET /api/sessions/<id>/context answers what the desktop's gauge shows, from
// real chat turns run through the real runner (only the model is scripted), the
// real session store and the real compact route.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { Adapter } from "../src/canonical-loop/adapter-contract.js";
import type { CanonicalChatContext } from "../src/canonical-loop/chat-runner.js";
import type { ServerContext } from "../src/server-context.js";
import type { ServerEvent, Session } from "../src/types.js";

const script = vi.hoisted(() => ({ adapter: null as null | (() => unknown), summarized: 0 }));
const broadcastAll = vi.hoisted(() => vi.fn());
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
  };
});

import { runChatViaCanonical } from "../src/canonical-loop/chat-runner.js";
import { recordSessionContextReading } from "../src/canonical-loop/session-context-reading.js";
import { resetSessionBaselines } from "../src/canonical-loop/session-baseline.js";
import { ANTHROPIC_ADAPTER_NAME } from "../src/canonical-loop/adapters/anthropic/types.js";
import { applyCheckpoint, checkpointedHistory } from "../src/context-manager/checkpoint-history.js";
import { effectiveContextWindow } from "../src/context-manager/effective-window.js";
import { PROVIDER_IDS, type ProviderId } from "../src/providers/provider-ids.js";
import { nothingOlder } from "../src/session/compact-refusal.js";
import type { Op } from "../src/ops/types.js";
import { SessionStore } from "../src/memory/session-store.js";
import { createPromptTelemetry, measurePromptSection } from "../src/prompt-telemetry.js";
import { handleCompactRoute } from "../src/routes/chat/compact-route.js";
import { emitContextStatus } from "../src/routes/chat/run-chat-turn/prepare-and-route.js";
import { handleSessionRoutes } from "../src/routes/sessions.js";
import { holdTurnsDuring } from "../src/session/compaction-hold.js";
import { sessionModelPins } from "../src/session/model-pin.js";
import { acquireTurn, releaseTurn } from "../src/session/turn-lock.js";
import { FakeAdapter, scriptTurn } from "./canonical-loop/fake-adapter.js";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";

const MODEL = "claude-opus-5-5";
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

/** Run one real chat turn whose rounds count these prompts; what the gauge was told. */
async function turn(prompts: number[], model = MODEL, provider = "anthropic"): Promise<ServerEvent[]> {
  const plans = prompts.map((tokens, i) => {
    const last = i === prompts.length - 1;
    const plan = scriptTurn(last ? { text: "done", terminal: "done" } : { toolCalls: [{ toolCallId: `c${n}-${i}`, tool: "look", args: {} }] });
    plan.result.providerState = {
      adapterName: ANTHROPIC_ADAPTER_NAME, adapterVersion: "1", viewCompacted: false,
      providerPayload: { model, usageInputTokens: 10, cacheReadTokens: tokens - 10, cacheCreateTokens: 0, usageOutputTokens: 5 },
    };
    return plan;
  });
  script.adapter = () => new FakeAdapter({ script: plans, name: ANTHROPIC_ADAPTER_NAME, version: "1" });
  const tools = [{ name: "look", description: "look", parameters: { type: "object", properties: {} }, execute: async () => ({ content: "ok" }) }];
  const text = "system";
  const section = { id: "s", label: "S", type: "static" as const, policy: "required" as const, text, measurement: measurePromptSection("s", "static", text) };
  const events: ServerEvent[] = [];
  for await (const ev of runChatViaCanonical({
    message: "go", sessionId: id, tools, security: {} as never,
    prepared: {
      provider, apiKey: "t", model, systemPrompt: text, tools, cleanHistory: [], images: [], temperature: 0, maxIterations: 5, reasoningEffort: "medium",
      renderedPromptSections: [section], localModelCapabilityProfile: null, authSource: "oauth",
      promptTelemetry: createPromptTelemetry({ profile: "full", provider: provider as never, model, prompt: text, tools, allToolCount: 1, historyMessageCount: 0, sections: [section.measurement] }),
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
    expect(body).toEqual({ known: true, ...numbers(gauge.at(-1)), model: MODEL, turnRunning: false, compacting: false, canCompact: true });
  });

  it("is not known before anything was measured, and still says whether it can be compacted", async () => {
    saved(4);
    expect(await ask()).toEqual({ status: 200, body: { known: false, model: MODEL, turnRunning: false, compacting: false, canCompact: false, reason: "Only 4 messages (need 10+)" } });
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
    const MODELS: Record<ProviderId, string> = {
      anthropic: MODEL, "anthropic-api": MODEL, codex: "gpt-6.2-sol", openai: "gpt-6.2-sol", xai: "grok-4.7",
      gemini: "gemini-4-carbon", "ollama-cloud": "gpt-oss-120b", local: "qwen3.8:27b-172k", custom: "grok-4.7",
    };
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
      expect((await ask()).body).toEqual({ known: false, model: MODEL, turnRunning: false, compacting: false, canCompact: false, reason: nothingOlder({ summary: "", coversThrough: 1 }) });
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
