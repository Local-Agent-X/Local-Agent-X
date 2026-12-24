// A figures-check pass waits its turn behind the run's other passes. Counted
// from submit, its deadline cancelled 50 passes overnight 2026-12-20, most of
// them seconds after they started, their model calls thrown away. A pass
// nobody watches is now given up only if it never started; running, its own
// wall clock bounds it and keeps its work. The pre-publish review, which
// someone is waiting on, still counts its wait.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Op } from "../ops/types.js";
import type { ToolDefinition } from "../types.js";

const h = vi.hoisted(() => ({ state: "queued" as string | undefined, cancelled: [] as string[], cloudCredentials: [] as unknown[] }));
vi.mock("../ops/op-store.js", () => ({ readOp: () => (h.state ? { canonical: { state: h.state } } : null) }));
vi.mock("./control-api.js", () => ({ opCancel: (id: string) => { h.cancelled.push(id); return { ok: true }; } }));
// The real transport, with a note of each credential one was built on.
vi.mock("./adapters/anthropic-transport.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./adapters/anthropic-transport.js")>();
  return {
    ...real,
    defaultAnthropicTransport: (pinned?: Parameters<typeof real.defaultAnthropicTransport>[0]) => {
      h.cloudCredentials.push(pinned?.credential);
      return real.defaultAnthropicTransport(pinned);
    },
  };
});

const { armWorkerOpDeadline, assertRunsOnChatProvider, chatModelForWorkerOp, configureWorkerOpRuntime } = await import("./worker-op-runtime.js");
const { createModelPinStore, sessionModelPins } = await import("../session/model-pin.js");
const { AUTH_PROVIDERS } = await import("../auth/auth-provider.js");
const { getLaxDir } = await import("../lax-data-dir.js");
const { invalidateLocalRuntimes, restoreProjectedLocalRuntime } = await import("../local-runtimes/cache.js");
const { PROVIDERS } = await import("../providers/registry.js");
const { getOrInitSecretsStore } = await import("../secrets.js");
const { SecurityLayer } = await import("../security/index.js");
const { loadSettings, saveSettings } = await import("../settings.js");
const { getToolsForOp, resetCanonicalRuntime, resolveAdapterFactory } = await import("./runtime.js");

beforeEach(() => { vi.useFakeTimers(); h.cancelled = []; });
afterEach(() => { vi.useRealTimers(); });

describe("armWorkerOpDeadline", () => {
  it("queuedOnly: a pass still waiting for a lane is given up", () => {
    h.state = "queued";
    armWorkerOpDeadline("op_wait", 1_000, "verification", { queuedOnly: true });
    vi.advanceTimersByTime(1_000);
    expect(h.cancelled).toEqual(["op_wait"]);
  });

  it("queuedOnly: a pass that is running is left to its own wall clock", () => {
    h.state = "running";
    armWorkerOpDeadline("op_run", 1_000, "verification", { queuedOnly: true });
    vi.advanceTimersByTime(1_000);
    expect(h.cancelled).toEqual([]);
  });

  it("without it, a running op is cancelled at the deadline, its wait counted", () => {
    h.state = "running";
    armWorkerOpDeadline("op_review", 1_000, "publish-review");
    vi.advanceTimersByTime(1_000);
    expect(h.cancelled).toEqual(["op_review"]);
  });

  it("a finished op is never cancelled", () => {
    h.state = "succeeded";
    armWorkerOpDeadline("op_done", 1_000, "verification");
    vi.advanceTimersByTime(1_000);
    expect(h.cancelled).toEqual([]);
  });
});

// A chat on a model on this machine wrote a brief (2026-12-22); the figures
// check, its correction and the re-check ran on the default cloud model. A pass
// the harness submits for a chat runs on that chat's model.
describe("the model a harness-submitted pass runs on", () => {
  let dir: string;
  beforeEach(() => { vi.useRealTimers(); dir = mkdtempSync(join(tmpdir(), "worker-op-pin-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("is the pin of the chat the pass works for, with its think level", () => {
    const pins = createModelPinStore(join(dir, "pins.json"));
    pins.set("chat-local", { provider: "local", model: "muse-glimmer-1.5:30b", effort: "high" });
    expect(chatModelForWorkerOp({ sessionId: "chat-local" }, pins)).toMatchObject({
      provider: "local", model: "muse-glimmer-1.5:30b", effort: "high",
    });
  });

  it("is the default in settings for a chat with no pin of its own", () => {
    const pins = createModelPinStore(join(dir, "pins.json"));
    pins.set("chat-local", { provider: "local", model: "muse-glimmer-1.5:30b" });
    expect(chatModelForWorkerOp({ sessionId: "chat-other" }, pins)).toBeNull();
  });

  it("a pinned chat's pass is refused when it would run on another provider", () => {
    const pins = createModelPinStore(join(dir, "pins.json"));
    const pin = pins.set("chat-local", { provider: "local", model: "muse-glimmer-1.5:30b" });
    expect(() => assertRunsOnChatProvider(pin, "anthropic")).toThrow(/runs on local.*not sent to anthropic/);
    expect(() => assertRunsOnChatProvider(pin, "local")).not.toThrow();
    expect(() => assertRunsOnChatProvider(null, "anthropic")).not.toThrow();
  });
});

// The whole configure step, on the real pin, settings and secrets stores: a
// Claude key is saved, so a provider with no credential falls back to Claude.
describe("configuring a pass the harness submits for a chat", () => {
  const CHAT = "chat-pinned";
  const CLAUDE_KEY = "made-up-claude-key";
  const LOCAL_MODEL = "muse-glimmer-1.5:30b";
  const tool: ToolDefinition = {
    name: "worker_op_runtime_probe",
    description: "test tool",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: "ok" }),
  };
  const savedSettings = { ...loadSettings() };
  const fetchSpy = vi.fn(async () => { throw new Error("configuring a pass must not reach the network"); });
  let dir: string;

  const secrets = () => getOrInitSecretsStore(getLaxDir());
  const passFor = (sessionId: string, preferredProvider?: string) => ({
    id: `op_pass_${sessionId}`, sessionId, lane: "background", attemptCount: 0,
    contextPack: { routing: { lane: "background", ...(preferredProvider ? { preferredProvider } : {}) } },
  }) as unknown as Op;
  const configure = (op: Op) => configureWorkerOpRuntime(op, `agent-op-${op.id}`, {
    tools: [tool], systemPrompt: "check the figures", security: new SecurityLayer(dir, "workspace"),
  });

  function expectNothingConfigured(op: Op): void {
    expect(resolveAdapterFactory(op)).toBeNull();
    expect(getToolsForOp(op.id)).toEqual([]);
    expect(op.runtimeDescriptor).toBeUndefined();
    expect(op.model).toBeUndefined();
    expect(op.contextPack.routing.authSource).toBeUndefined();
    expect(h.cloudCredentials).toEqual([]);
  }

  async function expectConfiguredOn(op: Op, adapterName: string, identity: Record<string, unknown>): Promise<void> {
    expect(op.runtimeDescriptor).toMatchObject(identity);
    expect(op.model).toBe(identity.model);
    expect(getToolsForOp(op.id).map((t) => t.name)).toEqual([tool.name]);
    expect((await resolveAdapterFactory(op)?.())?.name).toBe(adapterName);
  }

  beforeEach(() => {
    vi.useRealTimers();
    h.state = "queued";
    h.cloudCredentials = [];
    vi.stubEnv("LAX_DISABLE_OS_KEYCHAIN", "1");
    fetchSpy.mockClear();
    vi.stubGlobal("fetch", fetchSpy);
    dir = mkdtempSync(join(tmpdir(), "worker-op-configure-"));
    secrets().set("ANTHROPIC_API_KEY", CLAUDE_KEY);
    saveSettings({ ...savedSettings, customBaseUrl: "http://127.0.0.1:8099/v1" });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetCanonicalRuntime();
    invalidateLocalRuntimes();
    sessionModelPins().clear(CHAT);
    secrets().delete("ANTHROPIC_API_KEY");
    secrets().delete("CUSTOM_API_KEY");
    saveSettings(savedSettings);
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("a chat pinned to the owner's own server is refused, not sent to Claude, while the server's key is missing", async () => {
    sessionModelPins().set(CHAT, { provider: "custom", model: LOCAL_MODEL });
    const op = passFor(CHAT);
    await expect(configure(op)).rejects.toThrow(/runs on custom.*not sent to anthropic-api/);
    expectNothingConfigured(op);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("the same chat's pass runs on that server once the key is there", async () => {
    sessionModelPins().set(CHAT, { provider: "custom", model: LOCAL_MODEL });
    secrets().set("CUSTOM_API_KEY", "made-up-server-key");
    const op = passFor(CHAT);
    await configure(op);
    await expectConfiguredOn(op, "openai-compat", { provider: "custom", model: LOCAL_MODEL, authSource: "secrets-store" });
    expect(h.cloudCredentials).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // The keyless local provider always reports a credential, so its sign-in
  // adapter is made to report none: nothing real makes a local pin fall back.
  it("a chat pinned to a local model is refused, not sent to Claude, when local cannot be used", async () => {
    vi.spyOn(AUTH_PROVIDERS.local, "hasCredential").mockReturnValue(false);
    vi.spyOn(AUTH_PROVIDERS.local, "resolve").mockResolvedValue(null);
    sessionModelPins().set(CHAT, { provider: "local", model: LOCAL_MODEL });
    const op = passFor(CHAT);
    await expect(configure(op)).rejects.toThrow(/runs on local.*not sent to anthropic-api/);
    expectNothingConfigured(op);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a chat pinned to a local model has its pass run on it, with a Claude key saved", async () => {
    const file = join(dir, "runtime.json");
    writeFileSync(file, JSON.stringify({
      kind: "openai-compat", id: "lmstudio@127.0.0.1:1234", label: "LM Studio",
      endpoint: { baseUrl: "http://127.0.0.1:1234", origin: "auto" }, chatBaseUrl: "http://127.0.0.1:1234/v1",
      models: [{ id: LOCAL_MODEL, contextWindow: 65_536, tools: true }], refreshedAt: 1,
    }));
    restoreProjectedLocalRuntime(file);
    sessionModelPins().set(CHAT, { provider: "local", model: LOCAL_MODEL });
    const op = passFor(CHAT);
    await configure(op);
    await expectConfiguredOn(op, "openai-compat", {
      provider: "local", model: LOCAL_MODEL, authSource: "sentinel",
      target: { kind: "local-runtime", runtimeId: "lmstudio@127.0.0.1:1234" },
    });
    expect(h.cloudCredentials).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a chat with no pin is not refused: the same fallback runs its pass on Claude", async () => {
    sessionModelPins().set(CHAT, { provider: "custom", model: LOCAL_MODEL });
    const op = passFor("chat-unpinned", "custom");
    await configure(op);
    await expectConfiguredOn(op, "anthropic", { provider: "anthropic-api", model: PROVIDERS["anthropic-api"].defaultModel, authSource: "secrets-store" });
    expect(h.cloudCredentials).toEqual([CLAUDE_KEY]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
