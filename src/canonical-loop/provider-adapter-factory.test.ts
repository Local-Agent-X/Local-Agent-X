import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type { CredentialSource } from "../auth/auth-provider.js";
import type { DelegatedProviderRuntime } from "../ops/types.js";
import type { ProviderId } from "../providers/provider-ids.js";

const fixture = vi.hoisted(() => ({
  cloudModels: new Set<string>(),
  anthropicTransport: { stream: vi.fn() },
  codexTransport: { stream: vi.fn() },
  defaultAnthropicTransport: vi.fn(),
  defaultCodexTransport: vi.fn(),
  createAnthropicAdapter: vi.fn(),
  createCodexAdapter: vi.fn(),
  createOpenAICompatAdapter: vi.fn(),
  createGeminiNativeAdapter: vi.fn(),
  savedEffort: undefined as unknown,
  certified: false,
}));

vi.mock("../local-runtimes/index.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../local-runtimes/index.js")>();
  return {
    ...original,
    getLocalRuntimeById: (id: string) => id === "runtime-1" ? {
      id,
      chatBaseUrl: "http://127.0.0.1:1234/v1",
      models: [{ id: "shared-model", contextWindow: 8_192, tools: true }],
    } : null,
    hasPublishedCertification: () => fixture.certified,
  };
});

vi.mock("../ollama-cloud.js", () => ({
  isCloudModel: (model: string) => fixture.cloudModels.has(model),
}));

vi.mock("../settings.js", () => ({
  getSetting: (key: string) => key === "reasoningEffort" ? fixture.savedEffort : undefined,
}));

vi.mock("./adapters/openai-compat.js", () => ({
  createOpenAICompatAdapter: fixture.createOpenAICompatAdapter,
  resolveOpenAICompatTarget: async (_provider: string, options: { apiKey: string }, model: string) =>
    fixture.cloudModels.has(model)
      ? { baseURL: "https://ollama.example/v1", apiKey: "cloud-secret" }
      : { baseURL: "http://127.0.0.1:11434/v1", apiKey: options.apiKey || "ollama" },
}));
vi.mock("./adapters/anthropic-transport.js", () => ({ defaultAnthropicTransport: fixture.defaultAnthropicTransport }));
vi.mock("./adapters/codex-transport.js", () => ({ defaultCodexTransport: fixture.defaultCodexTransport }));
vi.mock("./adapters/anthropic.js", () => ({ createAnthropicAdapter: fixture.createAnthropicAdapter }));
vi.mock("./adapters/codex.js", () => ({ createCodexAdapter: fixture.createCodexAdapter }));
vi.mock("./adapters/gemini-native.js", () => ({ createGeminiNativeAdapter: fixture.createGeminiNativeAdapter }));

const {
  assertExactDelegatedRuntime,
  captureTargetCapabilitySnapshot,
  createProviderAdapterFactory,
  rewriteVerifiedLocalEndpointForContainer,
  resolveProviderRuntime,
} = await import("./provider-adapter-factory.js");

beforeEach(() => {
  delete process.env.LAX_CONTAINER_HOST_GATEWAY;
  fixture.cloudModels.clear();
  fixture.certified = false;
  fixture.savedEffort = undefined;
  vi.clearAllMocks();
  fixture.defaultAnthropicTransport.mockReturnValue(fixture.anthropicTransport);
  fixture.defaultCodexTransport.mockReturnValue(fixture.codexTransport);
  fixture.createAnthropicAdapter.mockReturnValue({ name: "anthropic" });
  fixture.createCodexAdapter.mockReturnValue({ name: "codex" });
});
afterEach(() => { delete process.env.LAX_CONTAINER_HOST_GATEWAY; });

describe("delegated provider runtime identity", () => {
  it("rewrites only a verified loopback endpoint to the explicit container gateway", () => {
    process.env.LAX_CONTAINER_HOST_GATEWAY = "172.18.0.1";
    expect(rewriteVerifiedLocalEndpointForContainer("http://127.0.0.1:11434/v1"))
      .toBe("http://172.18.0.1:11434/v1");
    expect(() => rewriteVerifiedLocalEndpointForContainer("https://remote.example/v1"))
      .toThrow("container_gateway_non_loopback");
    process.env.LAX_CONTAINER_HOST_GATEWAY = "evil.example.com";
    expect(() => rewriteVerifiedLocalEndpointForContainer("http://127.0.0.1:11434/v1"))
      .toThrow("container_gateway_invalid");
  });

  it("persists rejection over prior certification for the exact local target", () => {
    fixture.certified = true;
    const snapshot = captureTargetCapabilitySnapshot({
      provider: "local",
      model: "shared-model",
      target: {
        kind: "local-runtime",
        runtimeId: "runtime-1",
        endpointFingerprint: "1".repeat(64),
      },
    }, {
      runtimeId: "runtime-1",
      baseURL: "http://127.0.0.1:1234/v1",
      model: "shared-model",
      tier: "medium",
      maxTools: 24,
      contextWindow: 8_192,
      tools: { advertised: true, verified: true, rejectsTools: true },
    });

    expect(snapshot).toMatchObject({
      tools: "unsupported",
      toolsRejected: true,
      jsonMode: "supported",
      contextWindowTokens: 8_192,
      locality: "local",
    });
  });

  it("does not reuse a local profile from another model on the same runtime", () => {
    const snapshot = captureTargetCapabilitySnapshot({
      provider: "local",
      model: "model-b",
      target: {
        kind: "local-runtime",
        runtimeId: "runtime-1",
        endpointFingerprint: "1".repeat(64),
      },
    }, {
      runtimeId: "runtime-1",
      baseURL: "http://127.0.0.1:1234/v1",
      model: "model-a",
      tier: "medium",
      maxTools: 24,
      contextWindow: 8_192,
      tools: { advertised: true, verified: true, rejectsTools: true },
    });

    expect(snapshot).toMatchObject({
      tools: "unknown",
      toolsRejected: false,
      contextWindowTokens: null,
    });
  });

  it("keeps a true local model on the non-secret local credential source", async () => {
    const resolved = await resolveProviderRuntime("local", "qwen:14b", { apiKey: "ollama", authSource: "sentinel" });
    expect(resolved.identity).toMatchObject({
        provider: "local",
        credentialProvider: "local",
        authSource: "sentinel",
        model: "qwen:14b",
        runtime: "openai-compat",
        target: { kind: "local-config" },
    });
    expect(resolved.apiKey).toBe("ollama");
    expect(resolved.baseURL).toBe("http://127.0.0.1:11434/v1");
  });

  it("pins the Ollama Cloud credential source when Local picker resolves a cloud model", async () => {
    fixture.cloudModels.add("gemma-turbo");
    const resolved = await resolveProviderRuntime("local", "gemma-turbo", { apiKey: "ollama", authSource: "sentinel" });
    expect(resolved.identity).toMatchObject({
      provider: "local",
      credentialProvider: "ollama-cloud",
      model: "gemma-turbo",
      target: { kind: "ollama-cloud" },
    });
    expect(resolved.apiKey).toBe("cloud-secret");
  });

  it("rejects a credential source unrelated to the persisted provider", () => {
    expect(() => assertExactDelegatedRuntime({
      kind: "delegated-op",
      adapter: "provider-exact",
      provider: "openai",
      credentialProvider: "xai",
      authSource: "env",
      model: "gpt-5.5",
      runtime: "openai-compat",
      target: { kind: "provider-registry", endpointFingerprint: "0".repeat(64) },
      integrity: { scheme: "hmac-sha256-v1", mac: "0".repeat(64) },
    })).toThrow("credential provider");
  });

  it("rejects provider endpoints that could persist credentials in the URL", () => {
    expect(() => assertExactDelegatedRuntime({
      kind: "delegated-op",
      adapter: "provider-exact",
      provider: "custom",
      credentialProvider: "custom",
      authSource: "secrets-store",
      model: "custom-model",
      runtime: "openai-compat",
      target: { kind: "custom-config", endpointFingerprint: "0".repeat(64) },
      baseURL: "https://provider.example/v1?api_key=must-not-persist",
      integrity: { scheme: "hmac-sha256-v1", mac: "0".repeat(64) },
    })).toThrow("must not carry an executable URL");
  });

  it("rejects an attacker endpoint when its current canonical fingerprint differs", async () => {
    const admittedFingerprint = createHash("sha256")
      .update(new URL("https://provider.example/v1").href)
      .digest("hex");
    await expect(createProviderAdapterFactory({
      provider: "custom",
      credentialProvider: "custom",
      authSource: "secrets-store",
      model: "custom-model",
      runtime: "openai-compat",
      target: { kind: "custom-config", endpointFingerprint: admittedFingerprint },
      integrity: { scheme: "hmac-sha256-v1", mac: "0".repeat(64) },
    }, {
      apiKey: "custom-key",
      authSource: "secrets-store",
      customBaseURL: "https://attacker.example/v1",
    })).rejects.toThrow("canonical provider endpoint changed since submission");
  });

  it.each([
    ["anthropic", "anthropic", "env", fixture.defaultAnthropicTransport, fixture.createAnthropicAdapter, fixture.anthropicTransport],
    // The API-key entry shares the runtime and pins its own (store-held) key.
    ["anthropic-api", "anthropic", "secrets-store", fixture.defaultAnthropicTransport, fixture.createAnthropicAdapter, fixture.anthropicTransport],
    ["codex", "codex", "oauth", fixture.defaultCodexTransport, fixture.createCodexAdapter, fixture.codexTransport],
  ] as const)("pins the admitted credential and source into the %s transport", async (
    provider,
    runtime,
    authSource,
    createTransport,
    createAdapter,
    transport,
  ) => {
    const resolved = await resolveProviderRuntime(provider, "exact-model", {
      apiKey: "credential-must-stay-pinned",
      authSource,
    });
    const factory = await createProviderAdapterFactory({
      provider,
      credentialProvider: provider,
      authSource,
      model: "exact-model",
      runtime,
      target: resolved.identity.target,
      sessionId: "session-exact",
      integrity: { scheme: "hmac-sha256-v1", mac: "0".repeat(64) },
    }, {
      apiKey: "credential-must-stay-pinned",
      authSource,
      sessionId: "session-exact",
    });
    factory();
    expect(createTransport).toHaveBeenCalledWith({ credential: "credential-must-stay-pinned", source: authSource });
    expect(createAdapter).toHaveBeenCalledWith(expect.objectContaining({ transport, sessionId: "session-exact" }));
  });

  it("rejects a changed direct provider endpoint fingerprint", async () => {
    await expect(createProviderAdapterFactory({
      provider: "anthropic",
      credentialProvider: "anthropic",
      authSource: "env",
      model: "exact-model",
      runtime: "anthropic",
      target: { kind: "provider-registry", endpointFingerprint: "0".repeat(64) },
      integrity: { scheme: "hmac-sha256-v1", mac: "0".repeat(64) },
    }, {
      apiKey: "credential-must-stay-pinned",
      authSource: "env",
    })).rejects.toThrow("canonical provider endpoint changed");
  });
});

describe("disableThinking short-path mapping (cross-provider)", () => {
	async function buildCodexFactory(disableThinking?: boolean) {
		const resolved = await resolveProviderRuntime("codex", "exact-model", {
			apiKey: "credential-must-stay-pinned",
			authSource: "oauth",
		});
		const factory = await createProviderAdapterFactory({
			provider: "codex",
			credentialProvider: "codex",
			authSource: "oauth",
			model: "exact-model",
			runtime: "codex",
			target: resolved.identity.target,
			sessionId: "session-exact",
			integrity: { scheme: "hmac-sha256-v1", mac: "0".repeat(64) },
		}, {
			apiKey: "credential-must-stay-pinned",
			authSource: "oauth",
			sessionId: "session-exact",
			disableThinking,
		});
		factory();
	}

	it("forces reasoning effort low on the Codex adapter (no thinking switch there)", async () => {
		await buildCodexFactory(true);
		expect(fixture.createCodexAdapter).toHaveBeenLastCalledWith(
			expect.objectContaining({ reasoningEffort: "low" }),
		);
	});

	it("sends the owner's saved setting when the short path is not requested", async () => {
		fixture.savedEffort = "high";
		await buildCodexFactory(undefined);
		expect(fixture.createCodexAdapter).toHaveBeenLastCalledWith(
			expect.objectContaining({ reasoningEffort: "high" }),
		);
	});

	it("threads the flag to the Anthropic adapter unchanged", async () => {
		const resolved = await resolveProviderRuntime("anthropic", "exact-model", {
			apiKey: "credential-must-stay-pinned",
			authSource: "env",
		});
		const factory = await createProviderAdapterFactory({
			provider: "anthropic",
			credentialProvider: "anthropic",
			authSource: "env",
			model: "exact-model",
			runtime: "anthropic",
			target: resolved.identity.target,
			sessionId: "session-exact",
			integrity: { scheme: "hmac-sha256-v1", mac: "0".repeat(64) },
		}, {
			apiKey: "credential-must-stay-pinned",
			authSource: "env",
			sessionId: "session-exact",
			disableThinking: true,
		});
		factory();
		expect(fixture.createAnthropicAdapter).toHaveBeenLastCalledWith(
			expect.objectContaining({ disableThinking: true }),
		);
	});
});

// Voice moved off `disableThinking` onto `effort: "low"` (Anthropic's
// disabled-thinking mode can strand a tool call in visible text). Anthropic
// gets a real output_config.effort; the other runtimes have no effort field,
// so "low" must land on the SAME short path the boolean used — otherwise the
// switch silently restores full reasoning latency on Codex/Gemini/OpenAI voice.
describe("effort short-path mapping (cross-provider)", () => {
	async function buildFactory(runtime: "codex" | "anthropic", opts: { disableThinking?: boolean; effort?: "low" | "medium" | "high" | "xhigh" | "max"; reasoningEffort?: "low" | "medium" | "high"; forcedToolChoice?: { type: "tool"; name: string } }) {
		const authSource = runtime === "codex" ? "oauth" : "env";
		const resolved = await resolveProviderRuntime(runtime, "exact-model", {
			apiKey: "credential-must-stay-pinned",
			authSource,
		});
		const factory = await createProviderAdapterFactory({
			provider: runtime,
			credentialProvider: runtime,
			authSource,
			model: "exact-model",
			runtime,
			target: resolved.identity.target,
			sessionId: "session-exact",
			integrity: { scheme: "hmac-sha256-v1", mac: "0".repeat(64) },
		}, {
			apiKey: "credential-must-stay-pinned",
			authSource,
			sessionId: "session-exact",
			...opts,
		});
		factory();
	}

	it("threads effort to the Anthropic adapter verbatim", async () => {
		await buildFactory("anthropic", { effort: "low" });
		expect(fixture.createAnthropicAdapter).toHaveBeenLastCalledWith(
			expect.objectContaining({ effort: "low", disableThinking: undefined }),
		);
	});

	it("low effort takes the Codex short path even with disableThinking unset", async () => {
		await buildFactory("codex", { effort: "low" });
		expect(fixture.createCodexAdapter).toHaveBeenLastCalledWith(
			expect.objectContaining({ reasoningEffort: "low" }),
		);
	});

	// An Anthropic level above "low" says nothing about Codex: it runs at the
	// owner's setting rather than being re-tuned to the Anthropic level.
	it.each(["medium", "high", "xhigh", "max"] as const)(
		"%s effort leaves Codex on the owner's setting",
		async (effort) => {
			fixture.savedEffort = "minimal";
			await buildFactory("codex", { effort });
			expect(fixture.createCodexAdapter).toHaveBeenLastCalledWith(
				expect.objectContaining({ reasoningEffort: "minimal" }),
			);
		},
	);

	// A spoken turn runs with the typed turn's settings (server/spoken-turn-options.ts):
	// the user's reasoning setting and the first-tool pin reach the adapter as
	// they do on a chat turn.
	it("passes the caller's reasoning setting to Codex, and the short path still wins", async () => {
		await buildFactory("codex", { reasoningEffort: "medium" });
		expect(fixture.createCodexAdapter).toHaveBeenLastCalledWith(
			expect.objectContaining({ reasoningEffort: "medium" }),
		);
		await buildFactory("codex", { reasoningEffort: "high", effort: "low" });
		expect(fixture.createCodexAdapter).toHaveBeenLastCalledWith(
			expect.objectContaining({ reasoningEffort: "low" }),
		);
	});

	it.each(["codex", "anthropic"] as const)("passes the first-tool pin to the %s adapter", async (runtime) => {
		const pin = { type: "tool" as const, name: "search_past_sessions" };
		await buildFactory(runtime, { forcedToolChoice: pin });
		const adapter = runtime === "codex" ? fixture.createCodexAdapter : fixture.createAnthropicAdapter;
		expect(adapter).toHaveBeenLastCalledWith(expect.objectContaining({ forcedToolChoice: pin }));
	});

	it("the disableThinking short path still works on its own", async () => {
		await buildFactory("codex", { disableThinking: true });
		expect(fixture.createCodexAdapter).toHaveBeenLastCalledWith(
			expect.objectContaining({ reasoningEffort: "low" }),
		);
	});
});

// A background run (agent_spawn worker, cron, reviewer, resumed op) gives no
// think level of its own. It runs at the owner's saved setting on every
// runtime, as a typed chat turn does; before 2026-12-13 Claude ran these at the
// vendor default (high on Fable) under a "medium" setting, and a worker step
// took 8-10 minutes. Keyed by runtime, so a new runtime fails to compile here.
describe("a run that gives no think level uses the owner's setting (every runtime)", () => {
	const RUNTIMES: Record<DelegatedProviderRuntime, { provider: ProviderId; model: string; authSource: CredentialSource; adapter: () => ReturnType<typeof vi.fn>; level: (args: Record<string, unknown>) => unknown; expected: unknown }> = {
		anthropic: { provider: "anthropic", model: "claude-fable-5-2", authSource: "env", adapter: () => fixture.createAnthropicAdapter, level: (a) => a.effort, expected: "medium" },
		codex: { provider: "codex", model: "exact-model", authSource: "oauth", adapter: () => fixture.createCodexAdapter, level: (a) => a.reasoningEffort, expected: "medium" },
		"openai-compat": { provider: "local", model: "qwen:14b", authSource: "sentinel", adapter: () => fixture.createOpenAICompatAdapter, level: (a) => a.reasoningEffort, expected: "medium" },
		// Gemini's only knob is its thinking flag: a think level is on or off there.
		"gemini-native": { provider: "gemini", model: "gemini-4-pro", authSource: "env", adapter: () => fixture.createGeminiNativeAdapter, level: (a) => a.thinking, expected: true },
	};

	it.each(Object.entries(RUNTIMES))("%s", async (runtime, row) => {
		fixture.savedEffort = "medium";
		const resolved = await resolveProviderRuntime(row.provider, row.model, { apiKey: "credential-must-stay-pinned", authSource: row.authSource });
		expect(resolved.identity.runtime).toBe(runtime);
		const factory = await createProviderAdapterFactory({ ...resolved.identity, integrity: { scheme: "hmac-sha256-v1", mac: "0".repeat(64) } }, {
			apiKey: resolved.apiKey,
			authSource: row.authSource,
			sessionId: "session-exact",
		});
		factory();
		expect(row.level(row.adapter().mock.lastCall?.[0] as Record<string, unknown>)).toBe(row.expected);
	});

	it("a caller's own level still wins over the setting", async () => {
		fixture.savedEffort = "high";
		const resolved = await resolveProviderRuntime("anthropic", "claude-fable-5-2", { apiKey: "k", authSource: "env" });
		const factory = await createProviderAdapterFactory({ ...resolved.identity, integrity: { scheme: "hmac-sha256-v1", mac: "0".repeat(64) } }, {
			apiKey: "k", authSource: "env", sessionId: "s", reasoningEffort: "low",
		});
		factory();
		expect(fixture.createAnthropicAdapter.mock.lastCall?.[0]).toMatchObject({ effort: "low" });
	});
});
