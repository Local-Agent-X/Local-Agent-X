import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPromptTelemetry, measurePromptSection } from "../../prompt-telemetry.js";
import type { LocalRuntimeInfo } from "../../local-runtimes/types.js";

const { appendOpMessage, buildContextPack, writeOp, runtimeConfig } = vi.hoisted(() => ({
  runtimeConfig: { ollamaUrl: "http://127.0.0.1:9" } as { ollamaUrl: string; requestTimeLimitMinutes?: number },
  appendOpMessage: vi.fn(),
  buildContextPack: vi.fn(async () => ({ routing: {}, budget: {}, secrets: { allowed: [] } })),
  writeOp: vi.fn(),
}));

vi.mock("../../config.js", () => ({
  getRuntimeConfig: () => runtimeConfig,
}));
// Spread the real barrel rather than enumerating its exports: this mock listed
// them, resolve-target.ts later destructured one more (reprobeLocalModelWindow),
// and the test died on a missing export rather than on anything it asserts. The
// overrides below are the only members this seam exercises; anything else stays
// real, so a new export cannot break the test again. The typed form also holds
// the fixtures to the REAL LocalRuntimeInfo/LocalModel shapes — the old untyped
// factory let them drift into objects the seam could never receive.
const TEST_RUNTIME: LocalRuntimeInfo = {
  kind: "ollama",
  id: "ollama@test",
  label: "Ollama",
  endpoint: { baseUrl: "http://127.0.0.1:9", origin: "auto" },
  chatBaseUrl: "http://127.0.0.1:9/v1",
  models: [{ id: "local-small", contextWindow: 8_192, tools: true }],
  refreshedAt: 0,
};
vi.mock(import("../../local-runtimes/index.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  getLocalRuntimes: () => [TEST_RUNTIME],
  getRuntimeForModel: () => TEST_RUNTIME,
  localModelWindow: () => ({ tokens: TEST_RUNTIME.models[0].contextWindow!, provenance: "probed" as const }),
  getLocalModelCapabilityProfile: (baseURL: string, model: string) => ({
    runtimeId: "ollama@test", baseURL, model, tier: "medium", maxTools: 24,
    contextWindow: 8_192,
    tools: { advertised: true, verified: null, rejectsTools: false },
  }),
  refreshLocalRuntimes: vi.fn(),
}));
vi.mock("../../ollama-cloud.js", () => ({
  isCloudModel: () => false,
  getCloudOllamaCallTarget: () => null,
}));

vi.mock("../store.js", () => ({ appendOpMessage }));
vi.mock("../../ops/op-store.js", () => ({
  newOpId: vi.fn(() => "op_chat_turn_prompt_telemetry"),
  writeOp,
}));
vi.mock("../../ops/context-pack-builder.js", () => ({
  buildContextPack,
}));
vi.mock("../../ops/heartbeat.js", () => ({ getRetryPolicy: vi.fn(() => ({})) }));
vi.mock("../../ops/session-bridge.js", () => ({ trackOpForSession: vi.fn() }));

import { createChatOp } from "./create-op.js";

beforeEach(() => {
  appendOpMessage.mockClear();
  writeOp.mockClear();
  buildContextPack.mockClear();
  delete runtimeConfig.requestTimeLimitMinutes;
});

describe("createChatOp prompt telemetry", () => {
  it("persists the final dispatch after compact and truncation rows are folded exactly once", async () => {
    const basePrompt = "base system prompt";
    const augmentation = "\n\nprivate canary";
    const compactSummary = "[COMPACTED HISTORY]\nThe user already chose blue.";
    const truncationDigest = "<prior_conversation>Earlier work shipped.</prior_conversation>";
    const prepared = {
      provider: "openai",
      model: "qwen-test",
      targetPin: { provider: "anthropic" as const, model: "claude-opus-4-8" },
      maxIterations: 30,
      systemPrompt: basePrompt + augmentation,
      cleanHistory: [
        { role: "system", content: compactSummary },
        { role: "system", content: truncationDigest },
        { role: "user", content: "continue" },
      ],
      images: [],
      renderedPromptSections: [
        {
          id: "core",
          label: "Core",
          type: "static" as const,
          policy: "required" as const,
          text: basePrompt,
          measurement: measurePromptSection("core", "static", basePrompt),
        },
        {
          id: "security-canary",
          label: "Security Canary",
          type: "dynamic" as const,
          policy: "required" as const,
          text: augmentation,
          measurement: measurePromptSection("security-canary", "dynamic", augmentation),
        },
      ],
      promptTelemetry: createPromptTelemetry({
        profile: "full",
        provider: "openai",
        model: "qwen-test",
        prompt: basePrompt,
        tools: [],
        allToolCount: 1,
        historyMessageCount: 3,
        sections: [measurePromptSection("core", "static", basePrompt)],
      }),
    };
    const tools = [{
      name: "read",
      description: "Read a file",
      parameters: { type: "object", properties: {} },
      execute: vi.fn(),
    }];

    await createChatOp({
      message: "continue",
      sessionId: "sess-prompt-final",
      prepared,
      tools,
    } as never);

    const finalPrompt = [basePrompt + augmentation, compactSummary, truncationDigest].join("\n\n");
    expect(prepared.systemPrompt).toBe(finalPrompt);
    expect(prepared.systemPrompt.match(/COMPACTED HISTORY/g)).toHaveLength(1);
    expect(prepared.systemPrompt.match(/prior_conversation/g)).toHaveLength(2);
    expect(prepared.renderedPromptSections.map((section) => section.text).join(""))
      .toBe(finalPrompt);
    expect(prepared.renderedPromptSections.at(-1)).toMatchObject({
      id: "system-history",
      policy: "required",
    });

    const persisted = writeOp.mock.calls[0][0] as {
      sessionId: string;
      contextPack: { promptTelemetry: ReturnType<typeof createPromptTelemetry> };
    };
    expect(persisted.sessionId).toBe("sess-prompt-final");
    const telemetry = persisted.contextPack.promptTelemetry;
    expect(buildContextPack).toHaveBeenCalledWith(expect.objectContaining({
      preferredProvider: "openai",
      targetPin: { provider: "anthropic", model: "claude-opus-4-8" },
    }));
    expect(telemetry.characters).toBe(finalPrompt.length);
    expect(telemetry.utf8Bytes).toBe(Buffer.byteLength(finalPrompt, "utf8"));
    expect(telemetry.sections.map(section => section.id)).toEqual([
      "core", "security-canary", "system-history",
    ]);
    expect(telemetry.sections.reduce((sum, section) => sum + section.characters, 0)).toBe(finalPrompt.length);
    expect(JSON.stringify(telemetry)).not.toContain(compactSummary);
    expect(JSON.stringify(telemetry)).not.toContain(truncationDigest);

    const systemRowsPersistedAsMessages = appendOpMessage.mock.calls.filter(
      ([row]) => (row as { role?: string }).role === "system",
    );
    expect(systemRowsPersistedAsMessages).toHaveLength(0);
  });

  it("budgets after required system history is appended and persists the final section plan", async () => {
    const required = "identity";
    const optional = "manifest:" + "m".repeat(8_000);
    const compactSummary = "[COMPACTED HISTORY]\n" + "h".repeat(14_000);
    const prepared = {
      provider: "local",
      apiKey: "",
      model: "local-small",
      maxIterations: 30,
      systemPrompt: required + optional,
      cleanHistory: [
        { role: "system", content: compactSummary },
        { role: "user", content: "continue" },
      ],
      images: [],
      tools: [],
      renderedPromptSections: [
        {
          id: "core",
          label: "Core",
          type: "static" as const,
          policy: "required" as const,
          text: required,
          measurement: measurePromptSection("core", "static", required),
        },
        {
          id: "app-manifest",
          label: "App Map",
          type: "static" as const,
          policy: "degradable" as const,
          text: optional,
          measurement: measurePromptSection("app-manifest", "static", optional),
        },
      ],
      promptTelemetry: createPromptTelemetry({
        profile: "full",
        provider: "local",
        model: "local-small",
        prompt: required + optional,
        tools: [],
        allToolCount: 0,
        historyMessageCount: 2,
        sections: [
          measurePromptSection("core", "static", required),
          measurePromptSection("app-manifest", "static", optional),
        ],
      }),
      localModelCapabilityProfile: null,
    };

    await createChatOp({
      message: "continue",
      sessionId: "sess-final-budget",
      prepared,
      tools: [],
    } as never);

    expect(prepared.systemPrompt).not.toContain("manifest:");
    expect(prepared.systemPrompt).toContain(compactSummary);
    expect(prepared.renderedPromptSections.map((section) => section.id)).toEqual(["core", "system-history"]);
    expect(prepared.promptTelemetry.sections.map((section) => section.id)).toEqual(["core", "system-history"]);
    expect(prepared.promptTelemetry.characters).toBe(prepared.systemPrompt.length);
    expect(prepared.promptTelemetry.degradation).toMatchObject({
      mode: "constrained-local",
      reason: "required-sections-exceed-budget",
      includedSectionIds: ["core", "system-history"],
      degradedSections: [{ id: "app-manifest" }],
    });
    const persisted = writeOp.mock.calls.at(-1)![0] as {
      contextPack: { promptTelemetry: ReturnType<typeof createPromptTelemetry> };
    };
    expect(persisted.contextPack.promptTelemetry).toEqual(prepared.promptTelemetry);
  });
});

// A chat turn someone other than the owner started is theirs on its op, so
// what it submits or spawns stays theirs after the turn (ops/op-starter.ts).
const BASE_PROMPT = "base system prompt";
const prepared = () => ({
  provider: "openai", model: "qwen-test", maxIterations: 30, systemPrompt: BASE_PROMPT, cleanHistory: [], images: [],
  renderedPromptSections: [{ id: "core", label: "Core", type: "static" as const, policy: "required" as const, text: BASE_PROMPT, measurement: measurePromptSection("core", "static", BASE_PROMPT) }],
  promptTelemetry: createPromptTelemetry({
    profile: "full", provider: "openai", model: "qwen-test", prompt: BASE_PROMPT, tools: [], allToolCount: 0, historyMessageCount: 0, sections: [measurePromptSection("core", "static", BASE_PROMPT)],
  }),
});

describe("createChatOp who started it", () => {
  it("stamps the op with someone else, and nothing for the owner", async () => {
    const { acquireTurn, releaseTurn } = await import("../../session/turn-lock.js");
    const { OWNER_TURN, recordTurnStarter } = await import("../../session/turn-starter.js");
    const turns: Array<[string, Parameters<typeof recordTurnStarter>[1]]> = [
      ["sess-peer-op", { who: "other", by: "Agent X on Office PC" }],
      ["sess-owner-op", OWNER_TURN],
    ];
    for (const [sessionId, starter] of turns) {
      acquireTurn(sessionId, new AbortController());
      recordTurnStarter(sessionId, starter);
      await createChatOp({ message: "go", sessionId, prepared: prepared(), tools: [] } as never);
      releaseTurn(sessionId);
    }
    const [peerOp, ownerOp] = writeOp.mock.calls.map((call) => call[0] as { startedBy?: unknown });
    expect(peerOp.startedBy).toEqual({ who: "other", by: "Agent X on Office PC" });
    expect(ownerOp.startedBy).toBeUndefined();
  });

  it("stamps the op of a turn that came from the paired phone, and no other", async () => {
    const { acquireTurn, releaseTurn } = await import("../../session/turn-lock.js");
    const { OWNER_TURN, recordTurnStarter } = await import("../../session/turn-starter.js");
    const stamps: unknown[] = [];
    for (const phone of [true, false]) {
      acquireTurn("sess-phone-op", new AbortController());
      recordTurnStarter("sess-phone-op", OWNER_TURN, undefined, phone);
      stamps.push((await createChatOp({ message: "go", sessionId: "sess-phone-op", prepared: prepared(), tools: [] } as never)).op.fromPhone);
      releaseTurn("sess-phone-op");
    }
    expect(stamps).toEqual([true, undefined]);
  });

  it("is the op of the turn holding the chat, unless the run outlived its turn", async () => {
    const { acquireTurn, isOpOfRunningTurn, releaseTurn } = await import("../../session/turn-lock.js");
    const sessionId = "sess-turn-op", turn = new AbortController();
    const isItsOp = async (signal: AbortSignal): Promise<boolean> =>
      isOpOfRunningTurn(sessionId, (await createChatOp({ message: "go", sessionId, prepared: prepared(), tools: [], signal } as never)).op.id);
    acquireTurn(sessionId, turn);
    expect(await isItsOp(new AbortController().signal)).toBe(false);
    expect(await isItsOp(turn.signal)).toBe(true);
    releaseTurn(sessionId);
    expect(await isItsOp(turn.signal)).toBe(false);
  });
});

describe("createChatOp time limit per request", () => {
  const budgetFor = async (minutes: number | undefined) => {
    if (minutes === undefined) delete runtimeConfig.requestTimeLimitMinutes;
    else runtimeConfig.requestTimeLimitMinutes = minutes;
    buildContextPack.mockClear();
    const created = await createChatOp({ message: "go", sessionId: "sess-time-limit", prepared: prepared(), tools: [] } as never);
    const packInput = (buildContextPack.mock.calls[0] as unknown as [{ budget: { maxWallTimeMs: number } }])[0];
    expect(packInput.budget.maxWallTimeMs).toBe(created.wallClockMs);
    return created.wallClockMs;
  };

  it("defaults to 2 hours when the setting was never saved", async () => {
    expect(await budgetFor(undefined)).toBe(2 * 60 * 60_000);
  });

  it("uses the minutes the user set", async () => {
    expect(await budgetFor(300)).toBe(300 * 60_000);
  });

  it("0 means no limit: a 0 budget, which the worker never arms", async () => {
    expect(await budgetFor(0)).toBe(0);
  });
});
