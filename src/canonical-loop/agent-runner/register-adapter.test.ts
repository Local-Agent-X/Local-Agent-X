import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Op } from "../../ops/types.js";
import type { ResolvedProviderRuntime } from "../provider-adapter-factory.js";
import type { CanonicalAgentOptions } from "./types.js";

const mocks = vi.hoisted(() => ({
  registerAdapterForOp: vi.fn(),
  resolveCredential: vi.fn(async () => ({ provider: "anthropic", credential: "oauth:test", source: "oauth" })),
  createProviderAdapterFactory: vi.fn(async () => () => ({ name: "anthropic" })),
  getLocalModelCapabilityProfile: vi.fn((): ResolvedProviderRuntime["localModelCapabilityProfile"] => null),
  captureTargetCapabilitySnapshot: vi.fn(() => ({
    targetIdentity: "local-runtime:runtime-a:" + "a".repeat(64),
    tools: "unknown",
    toolsRejected: false,
    vision: "unknown",
    streaming: "unknown",
    jsonMode: "unknown",
    localFiles: "unknown",
    contextWindowTokens: null,
    locality: "local",
  })),
  resolveProviderRuntime: vi.fn(async (): Promise<ResolvedProviderRuntime> => ({
    identity: {
      provider: "anthropic",
      credentialProvider: "anthropic",
      authSource: "oauth",
      model: "claude-opus-4-8",
      runtime: "anthropic",
      target: { kind: "provider-registry", endpointFingerprint: "0".repeat(64) },
    },
    apiKey: "oauth:test",
    localModelCapabilityProfile: null,
  })),
}));

vi.mock("../runtime.js", () => ({ registerAdapterForOp: mocks.registerAdapterForOp }));
vi.mock("../provider-adapter-factory.js", () => ({
  captureTargetCapabilitySnapshot: mocks.captureTargetCapabilitySnapshot,
  createProviderAdapterFactory: mocks.createProviderAdapterFactory,
  resolveProviderRuntime: mocks.resolveProviderRuntime,
}));
vi.mock("../../auth/resolve.js", () => ({
  resolveCredential: mocks.resolveCredential,
}));
vi.mock("../../config.js", () => ({ getRuntimeConfig: () => ({ openaiApiKey: undefined }) }));
vi.mock("../../providers/ollama-capability-probe.js", () => ({
  probeOllamaCapabilities: vi.fn(async () => undefined),
}));
vi.mock("../../local-runtimes/index.js", () => ({
  getLocalModelCapabilityProfile: mocks.getLocalModelCapabilityProfile,
}));
vi.mock("../runtime-integrity.js", () => ({
  sealDelegatedRuntime: (_opId: string, descriptor: object) => ({
    ...descriptor,
    integrity: { scheme: "hmac-sha256-v1", mac: "0".repeat(64) },
  }),
}));

import { registerProviderAdapter, resolveAgentProviderRuntime } from "./register-adapter.js";

describe("registerProviderAdapter", () => {
  beforeEach(() => vi.clearAllMocks());

  it("pins the admitted credential source and interactive transport options", async () => {
    const options = {
      provider: "anthropic",
      model: "claude-opus-4-8",
      apiKey: "oauth:test",
      authSource: "oauth",
      systemPrompt: "voice prompt",
      maxTokens: 320,
      preferAnthropicDirectHttp: true,
    } as CanonicalAgentOptions;
    const op = { id: "op-voice" } as Op;

    await registerProviderAdapter(op, options, "voice-session");

    expect(mocks.createProviderAdapterFactory).toHaveBeenCalledWith(
      expect.objectContaining({ authSource: "oauth", sessionId: "voice-session" }),
      expect.objectContaining({
        apiKey: "oauth:test",
        authSource: "oauth",
        systemPrompt: "voice prompt",
        maxTokens: 320,
        preferAnthropicDirectHttp: true,
      }),
    );
    expect(mocks.registerAdapterForOp).toHaveBeenCalledWith("op-voice", expect.any(Function));
  });

  // Voice reads the reply's text aloud, so a note for the eye must not become
  // text on a voice turn (anthropic-client/thinking-display.ts).
  it("a voice turn's reply is spoken; every other op's is not", async () => {
    const base = { provider: "anthropic", model: "claude-sonnet-5-5", apiKey: "oauth:test", authSource: "oauth" } as CanonicalAgentOptions;
    await registerProviderAdapter({ id: "op-voice", type: "voice_turn" } as Op, base, "s");
    expect(mocks.createProviderAdapterFactory).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ spokenReply: true }));
    for (const type of ["chat_turn", "agent_spawn"]) {
      await registerProviderAdapter({ id: "op-typed", type } as Op, base, "s");
      expect(mocks.createProviderAdapterFactory).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ spokenReply: false }));
    }
  });

  it("a delegated agent must call a tool first; a chat turn that says so may just answer", async () => {
    const base = { provider: "anthropic", model: "claude-opus-4-8", apiKey: "oauth:test", authSource: "oauth" };
    await registerProviderAdapter({ id: "op-agent" } as Op, base as CanonicalAgentOptions, "s");
    expect(mocks.createProviderAdapterFactory).toHaveBeenLastCalledWith(
      expect.anything(), expect.objectContaining({ requireToolOnFirstTurn: true }));
    const pin = { type: "tool" as const, name: "search_past_sessions" };
    await registerProviderAdapter({ id: "op-voice" } as Op, {
      ...base, requireToolOnFirstTurn: false, reasoningEffort: "medium", forcedToolChoice: pin,
    } as CanonicalAgentOptions, "s");
    expect(mocks.createProviderAdapterFactory).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ requireToolOnFirstTurn: false, reasoningEffort: "medium", forcedToolChoice: pin }),
    );
  });

  it("uses one resolved local target for prompt evidence and durable identity", async () => {
    const first: ResolvedProviderRuntime = {
      identity: {
        provider: "local",
        credentialProvider: "local",
        authSource: "sentinel",
        model: "local-model",
        runtime: "openai-compat",
        target: { kind: "local-runtime", runtimeId: "runtime-a", endpointFingerprint: "a".repeat(64) },
      },
      apiKey: "ollama",
      baseURL: "http://127.0.0.1:11434/v1",
      localModelCapabilityProfile: {
        runtimeId: "runtime-a",
        baseURL: "http://127.0.0.1:11434/v1",
        model: "local-model",
        tier: "weak",
        maxTools: 8,
        contextWindow: 8_192,
        tools: { advertised: true, verified: null, rejectsTools: false },
      },
    };
    const second: ResolvedProviderRuntime = {
      ...first,
      identity: {
        ...first.identity,
        target: { kind: "local-runtime", runtimeId: "runtime-b", endpointFingerprint: "b".repeat(64) },
      },
    };
    mocks.resolveCredential.mockResolvedValue({ provider: "local", credential: "ollama", source: "sentinel" });
    mocks.resolveProviderRuntime.mockResolvedValueOnce(first).mockResolvedValue(second);
    mocks.getLocalModelCapabilityProfile.mockReturnValue(first.localModelCapabilityProfile);
    const options = {
      provider: "local",
      model: "local-model",
      apiKey: "ollama",
      systemPrompt: "degraded exact prompt",
    } as CanonicalAgentOptions;
    const prepared = await resolveAgentProviderRuntime(options);
    const op = { id: "op-one-resolution" } as Op;
    await registerProviderAdapter(op, options, "one-resolution", prepared);

    expect(mocks.resolveProviderRuntime).toHaveBeenCalledTimes(1);
    expect(prepared.resolvedRuntime.localModelCapabilityProfile?.runtimeId).toBe("runtime-a");
    expect(op.runtimeDescriptor).toMatchObject({
      target: { kind: "local-runtime", runtimeId: "runtime-a", endpointFingerprint: "a".repeat(64) },
    });
    expect(mocks.createProviderAdapterFactory).toHaveBeenCalledWith(
      expect.objectContaining({ target: expect.objectContaining({ runtimeId: "runtime-a" }) }),
      expect.objectContaining({ systemPrompt: "degraded exact prompt" }),
    );
  });
});
