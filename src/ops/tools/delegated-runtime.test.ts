import { afterEach, describe, expect, it, vi } from "vitest";
import type { Op } from "../types.js";
import { ProjectStore } from "../../agent-store/project-store.js";
import { setSessionProject } from "../../session/project.js";
import { clearSessionWorkRoot, sessionWorkRootOf } from "../../workspace/paths.js";

const fixture = vi.hoisted(() => ({
  register: vi.fn(),
  factory: vi.fn(() => ({ name: "exact-factory" })),
  createFactory: vi.fn(),
  installRuntime: vi.fn(),
  beltCalls: [] as Array<{ lane: string; workRoot?: string }>,
  allowed: [] as Array<{ path: string; sessionId?: string }>,
  resolveArgs: [] as Array<{ provider?: string; model?: string }>,
  pins: {} as Record<string, { providerOverride?: string; modelOverride?: string; reasoningEffortOverride?: string }>,
}));

vi.mock("../../config.js", () => ({ getRuntimeConfig: () => ({ workspace: "C:/tmp/lax/workspace" }) }));
vi.mock("../../lax-data-dir.js", () => ({ getLaxDir: () => "C:/tmp/lax" }));
vi.mock("../../secrets.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../secrets.js")>();
  return { ...actual, getOrInitSecretsStore: () => ({}) };
});
vi.mock("../../session/model-pin.js", () => ({
  pinnedRequestOverrides: (sessionId: string) => fixture.pins[sessionId] ?? {},
}));
vi.mock("../../agent-request/resolve-provider.js", () => ({
  resolveProvider: async (_config: unknown, _secrets: unknown, _dir: string, provider?: string, model?: string) => (fixture.resolveArgs.push({ provider, model }), {
    provider: "local",
    model: "nondefault-local-model",
    apiKey: "ollama",
    authSource: "sentinel",
  }),
}));
vi.mock("../../canonical-loop/provider-adapter-factory.js", () => ({
  resolveProviderRuntime: async () => ({
    identity: {
      provider: "local",
      credentialProvider: "local",
      authSource: "sentinel",
      model: "nondefault-local-model",
      runtime: "openai-compat",
      target: { kind: "local-config", endpointFingerprint: "1".repeat(64) },
    },
    apiKey: "resolved-target-key",
  }),
  createProviderAdapterFactory: fixture.createFactory,
}));
vi.mock("../../canonical-loop/runtime.js", () => ({ registerAdapterForOp: fixture.register }));
vi.mock("../../canonical-loop/runtime-integrity.js", () => ({
  sealDelegatedRuntime: (_opId: string, descriptor: object) => ({
    ...descriptor,
    integrity: { scheme: "hmac-sha256-v1", mac: "0".repeat(64) },
  }),
}));
vi.mock("../../security/index.js", () => ({
  SecurityLayer: class {
    constructor(public workspace: string, public fileAccessMode: string) {}
    addAllowedPath(path: string, sessionId?: string) { fixture.allowed.push({ path, sessionId }); }
  },
}));
vi.mock("../../security/layer/index.js", () => ({
  loadFileAccessModeAtLeast: (floor: string) => floor,
}));
vi.mock("../../tool-policy/index.js", () => ({
  loadToolPolicy: () => ({ runtimeFingerprint: () => "4".repeat(64) }),
}));
vi.mock("./delegated-toolset.js", () => ({
  delegatedToolsetForOp: (lane: string, opts: { workRoot?: string } = {}) => {
    fixture.beltCalls.push({ lane, workRoot: opts.workRoot });
    return [{
      name: `read-${lane}`,
      description: "read a file",
      parameters: { type: "object" },
      execute: async () => ({ content: "" }),
    }];
  },
}));
// Faithful-shape fake: mirrors what the real buildAgentRuntimeSurface derives
// from its inputs, so the assertions below pin what shared.ts PASSES (system
// prompt, toolset, call context, session key) — the real derivation is
// covered by the agent-runner suites.
vi.mock("../../canonical-loop/agent-runner/runtime-surface.js", () => ({
  buildAgentRuntimeSurface: (
    options: { systemPrompt: string; tools: Array<{ name: string }>; callContext?: string },
    sessionId: string,
  ) => ({
    kind: "agent-runner",
    systemPrompt: options.systemPrompt,
    tools: options.tools.map((tool) => ({ name: tool.name, fingerprint: "2".repeat(64) })),
    security: {
      workspace: "C:/tmp/lax/workspace",
      fileAccessMode: "workspace",
      inlineEvalPolicy: "refuse",
      allowedPaths: [],
      ...(sessionWorkRootOf(sessionId) ? { sessionWorkRoot: sessionWorkRootOf(sessionId) } : {}),
      configFingerprint: "3".repeat(64),
    },
    toolPolicyFingerprint: "4".repeat(64),
    threatEngine: false,
    rbac: false,
    callContext: options.callContext ?? "api",
  }),
  installOpToolRuntime: fixture.installRuntime,
}));

fixture.createFactory.mockResolvedValue(fixture.factory);
const { chatModelFor, configureDelegatedRuntime, delegatedOwnerSessionId } = await import("./shared.js");
const { DELEGATED_WORKER_PROMPT, delegatedBuildWorkerPrompt } = await import("../../server/background-jobs/prompts.js");

afterEach(() => {
  fixture.beltCalls.length = 0;
  fixture.allowed.length = 0;
  fixture.installRuntime.mockClear();
  fixture.createFactory.mockClear();
  fixture.resolveArgs.length = 0;
  fixture.pins = {};
});

// Owner decision 2026-12-13: a worker runs on the chat's model and at its
// think level, unless the task names another; agent_spawn's workers already did.
describe("a submitted worker's model and think level", () => {
  it.each(["httpKeyOpenAi", "cerebras"])("a preference that names no provider (%s) is no preference; a chat's pin is asked for as it stands", async (hint) => {
    const op = (routing: object) => ({ id: "op-hint", lane: "interactive", contextPack: { routing: { lane: "interactive", preferredProvider: hint, ...routing } } }) as Op;
    await configureDelegatedRuntime(op({}), "chat");
    expect(fixture.resolveArgs.at(-1)).toEqual({ provider: undefined, model: undefined });
    await configureDelegatedRuntime(op({ targetPin: { provider: "cerebras" } }), "chat");
    expect(fixture.resolveArgs.at(-1)).toEqual({ provider: "cerebras", model: undefined });
  });

  it("are the submitting chat's own", () => {
    fixture.pins["chat"] = { providerOverride: "anthropic", modelOverride: "claude-opus-5-5", reasoningEffortOverride: "low" };
    expect(chatModelFor("chat", undefined)).toEqual({ targetPin: { provider: "anthropic", model: "claude-opus-5-5" }, reasoningEffort: "low" });
    expect(chatModelFor("chat", "anthropic")).toEqual({ targetPin: { provider: "anthropic", model: "claude-opus-5-5" }, reasoningEffort: "low" });
  });

  it("leave the model to a provider the task names, and keep the chat's think level", () => {
    fixture.pins["chat"] = { providerOverride: "anthropic", modelOverride: "claude-opus-5-5", reasoningEffortOverride: "high" };
    expect(chatModelFor("chat", "openai")).toEqual({ reasoningEffort: "high" });
  });

  it("are the settings' for a chat with no pin, and for an unattended submission", () => {
    expect(chatModelFor("chat", undefined)).toEqual({});
    expect(chatModelFor("", undefined)).toEqual({});
  });

  it("reach the provider chain and the adapter, where a run rebuilt after a restart reads them too", async () => {
    const op = {
      id: "op-chat-model",
      lane: "interactive",
      contextPack: { routing: { lane: "interactive", targetPin: { provider: "local", model: "chat-model" }, reasoningEffort: "low" } },
    } as Op;
    await configureDelegatedRuntime(op, "chat");
    expect(fixture.resolveArgs).toEqual([{ provider: "local", model: "chat-model" }]);
    expect(fixture.createFactory.mock.calls[0][1]).toMatchObject({ reasoningEffort: "low" });
  });

  it("leave the provider chain to the named provider and the settings without a chat model", async () => {
    const op = { id: "op-named", lane: "interactive", contextPack: { routing: { lane: "interactive", preferredProvider: "local" } } } as Op;
    await configureDelegatedRuntime(op, "chat");
    expect(fixture.resolveArgs).toEqual([{ provider: "local", model: undefined }]);
    expect(fixture.createFactory.mock.calls[0][1]).toMatchObject({ reasoningEffort: undefined });
  });
});

describe("configureDelegatedRuntime", () => {
  it("seals in the instructions of the project the submitting chat is filed in", async () => {
    // The data dir is mocked to a real folder here, so nothing is saved in it.
    const get = vi.spyOn(ProjectStore.getInstance(), "get").mockReturnValue({ id: "proj-x", name: "Shop", description: "", agentIds: [], createdAt: 1, updatedAt: 1, instructions: "Never use em dashes." });
    setSessionProject("chat-filed", "proj-x");
    try {
      const op = { id: "op-filed", lane: "interactive", contextPack: { routing: { lane: "interactive" } } } as Op;
      await configureDelegatedRuntime(op, "chat-filed");
      const prompt = (op.runtimeDescriptor as { surface: { systemPrompt: string } }).surface.systemPrompt;
      expect(prompt.startsWith(DELEGATED_WORKER_PROMPT)).toBe(true);
      expect(prompt).toContain("Never use em dashes.");
    } finally {
      setSessionProject("chat-filed", null);
      get.mockRestore();
    }
  });

  it("binds the op record to the submitting session, or to the op itself when unattended", () => {
    expect(delegatedOwnerSessionId("op-unattended", "")).toBe("op-unattended");
    expect(delegatedOwnerSessionId("op-attended", "chat-session")).toBe("chat-session");
  });

  it("stamps and registers one authoritative provider/model/runtime identity under the op's own session", async () => {
    const op = {
      id: "op-configure-exact",
      lane: "interactive",
      contextPack: { routing: { lane: "interactive", preferredProvider: "local" } },
    } as Op;

    await configureDelegatedRuntime(op, "session-exact");

    expect(op.model).toBe("nondefault-local-model");
    const { surface, ...identity } = op.runtimeDescriptor as unknown as Record<string, unknown> & { surface: unknown };
    expect(identity).toEqual({
      kind: "delegated-op",
      adapter: "provider-exact",
      provider: "local",
      credentialProvider: "local",
      authSource: "sentinel",
      model: "nondefault-local-model",
      runtime: "openai-compat",
      target: { kind: "local-config", endpointFingerprint: "1".repeat(64) },
      // The worker's tool runtime is keyed by its op id; the submitting chat
      // is carried separately so progress still routes there.
      sessionId: "op-configure-exact",
      parentSessionId: "session-exact",
      integrity: { scheme: "hmac-sha256-v1", mac: "0".repeat(64) },
    });
    // The descriptor now carries a durable surface — sealed IN the MAC — so
    // recovery can rebuild the worker's tools, dispatcher, and system prompt.
    expect(surface).toMatchObject({
      kind: "agent-runner",
      systemPrompt: DELEGATED_WORKER_PROMPT,
      callContext: "delegated",
    });
    const tools = (surface as { tools: Array<{ name: string }> }).tools;
    expect(tools.length).toBeGreaterThan(0);
    expect(tools[0].name).toBe("read-interactive");
    expect(fixture.beltCalls).toEqual([{ lane: "interactive", workRoot: undefined }]);
    expect(fixture.allowed).toEqual([]);
    expect(fixture.createFactory).toHaveBeenCalledWith(op.runtimeDescriptor, {
      apiKey: "resolved-target-key",
      authSource: "sentinel",
      customBaseURL: undefined,
      sessionId: "op-configure-exact",
      systemPrompt: DELEGATED_WORKER_PROMPT,
      requireToolOnFirstTurn: true,
    });
    expect(fixture.register).toHaveBeenCalledWith(op.id, fixture.factory);
    // First-run in-process turns get a live dispatcher + tool list at once,
    // keyed by the op's session, with the parent threaded explicitly.
    expect(fixture.installRuntime).toHaveBeenCalledTimes(1);
    const [installedOp, installedOpts] = fixture.installRuntime.mock.calls[0];
    expect(installedOp).toBe(op);
    expect(installedOpts).toMatchObject({ sessionId: "op-configure-exact", parentSessionId: "session-exact", callContext: "delegated" });
    expect(installedOpts.tools.map((t: { name: string }) => t.name)).toEqual(["read-interactive"]);
    const durableState = JSON.stringify({ descriptor: op.runtimeDescriptor, telemetry: op.contextPack.promptTelemetry });
    expect(durableState).not.toContain("resolved-target-key");
  });

  it("an unattended submission carries no parent and routes nowhere else", async () => {
    const op = {
      id: "op-unattended-exact",
      lane: "background",
      contextPack: { routing: { lane: "background" } },
    } as Op;

    await configureDelegatedRuntime(op, "");

    const descriptor = op.runtimeDescriptor as unknown as Record<string, unknown>;
    expect(descriptor.sessionId).toBe("op-unattended-exact");
    expect("parentSessionId" in descriptor).toBe(false);
    const [, installedOpts] = fixture.installRuntime.mock.calls[0];
    expect("parentSessionId" in installedOpts).toBe(false);
  });

  it("a build worker's work root is registered under the op id before the surface is built, and the build prompt is sealed", async () => {
    const workRoot = "C:/tmp/lax/workspace/apps/proj";
    const op = {
      id: "op-build-exact",
      lane: "build",
      contextPack: { routing: { lane: "build", workRoot } },
    } as Op;
    try {
      await configureDelegatedRuntime(op, "session-build");

      expect(fixture.beltCalls).toEqual([{ lane: "build", workRoot }]);
      expect(fixture.allowed).toEqual([{ path: workRoot, sessionId: "op-build-exact" }]);
      expect(sessionWorkRootOf("op-build-exact")).toBeTruthy();
      expect(sessionWorkRootOf("session-build")).toBeUndefined();
      const surface = (op.runtimeDescriptor as unknown as { surface: { systemPrompt: string; security: { sessionWorkRoot?: string } } }).surface;
      expect(surface.systemPrompt).toBe(delegatedBuildWorkerPrompt(workRoot));
      expect(surface.security.sessionWorkRoot).toBe(sessionWorkRootOf("op-build-exact"));
      expect(fixture.createFactory.mock.calls[0][1]).toMatchObject({ systemPrompt: delegatedBuildWorkerPrompt(workRoot) });
    } finally {
      clearSessionWorkRoot("op-build-exact");
    }
  });
});
