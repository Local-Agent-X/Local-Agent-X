import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assessRequestFit } from "../context-manager/request-fit.js";
import { resolveOutputReserve } from "../context-manager/output-reserve.js";
import { invalidateLocalRuntimes, restoreProjectedLocalRuntime } from "../local-runtimes/cache.js";
import {
  candidateWithinBudget,
  buildRuntimeFailoverState,
  attemptRuntimeFailover,
  attemptedTargetsForEpoch,
  failoverPolicyAllows,
  runtimeFailoverEnabled,
  runtimeFailureFeedsRouting,
  resourceLocksAfterRuntimeFailover,
} from "./runtime-failover.js";
import { normalizeRuntimeFailure } from "./runtime-failure-category.js";
import { targetMeetsRequirements } from "./target-requirements.js";
import type { TargetCapabilitySnapshot } from "../ops/operation-requirements.js";
import { BROADCAST_KEYS, FLIPPABLE_SETTINGS } from "../settings-schema.js";
import { providerStateAcrossRuntimeBoundary } from "./turn-loop/build-input.js";
import { isRuntimeFailoverBoundary } from "../ops/target-identity.js";
import type { ExactDelegatedRuntimeDescriptor, Op } from "../ops/types.js";
import { bootstrapProviderMatrix } from "../ops/provider-matrix.js";
import { readOp, writeOpStrict } from "../ops/op-store.js";
import type { ProviderId } from "../providers/provider-ids.js";
import { loadSettings, reloadSettings, saveSettings, setSetting } from "../settings.js";
import { resolveProviderRuntime } from "./provider-adapter-factory.js";
import { unregisterAdapterForOp } from "./runtime.js";
import { sealDelegatedRuntime } from "./runtime-integrity.js";

// Which providers are signed in, and which were asked for their credential.
const signIns = vi.hoisted(() => ({ signedIn: new Set<string>(), asked: [] as string[] }));
vi.mock("../auth/resolve.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../auth/resolve.js")>(),
  resolveCredential: async (provider: ProviderId) => {
    signIns.asked.push(provider);
    return signIns.signedIn.has(provider)
      ? { provider, source: "oauth" as const, credential: `fake-${provider}-sign-in` }
      : null;
  },
}));

const capable: TargetCapabilitySnapshot = {
  tools: "supported",
  toolsRejected: false,
  vision: "supported",
  streaming: "supported",
  jsonMode: "supported",
  localFiles: "supported",
  contextWindowTokens: 200_000,
  locality: "remote",
};

describe("runtime failover failure taxonomy", () => {
  it.each([
    ["http_429", "", "rate_limit"],
    ["transport_exception", "socket hang up", "timeout"],
    ["http_503", "capacity exhausted", "overloaded"],
    ["runtime_reconstruction_unavailable", "", "timeout"],
    ["http_404", "unknown model", "model_not_found"],
    ["http_401", "expired token", "auth"],
    ["http_402", "billing exhausted", "billing"],
    ["http_500", "", "server_error"],
    ["transport_exception", "getaddrinfo ENOTFOUND api.example.com", "timeout"],
    // A quota wall with no reset is the account out of money: it still fails
    // over, but is not routing evidence against the target.
    ["provider_error", "insufficient_quota: you exceeded your current quota", "billing"],
    ["provider_error", "insufficient_quota: you exceeded your current quota, retry after 30s", "rate_limit"],
    ["http_403", "used all available credits or reached its monthly spending limit", "billing"],
    ["provider_error", "model 'llama9' not found, try pulling it first", "model_not_found"],
    ["provider_error", "the service is at capacity", "overloaded"],
    // Failover reads a bare 402/404 and any billing or payment word loosely,
    // as it always has: each of these failed over before and still does.
    ["provider_error", "404 page not found", "model_not_found"],
    ["provider_error", "got 404 from upstream", "model_not_found"],
    ["provider_error", "upstream returned 402", "billing"],
    ["provider_error", "billing issue on your account", "billing"],
    ["provider_error", "payment method is required", "billing"],
    ["http_429", "rate limit reached, billing tier 1", "billing"],
    // Anthropic's out-of-credit 400 did not fail over; it is billing now.
    ["http_400", "Your credit balance is too low to access the Anthropic API.", "billing"],
    // Gemini's quota 429 with no RetryInfo is a limit that lifts, routing evidence.
    ["http_429", "Resource has been exhausted (e.g. check quota). RESOURCE_EXHAUSTED", "rate_limit"],
  ])("normalizes %s", (code, message, expected) => {
    expect(normalizeRuntimeFailure(code, message)).toBe(expected);
  });

  it.each([
    ["unknown", "something odd"],
    ["approval_required", "approve this"],
    ["security_block", "policy denied"],
    ["verification_failed", "tests failed"],
    ["aborted", "cancelled"],
    ["provider_error", "content_filter: the response was blocked"],
    ["provider_error", "capacity planning doc not found in the index"],
    ["", "quota_exceeded"],
    ["", "error: quota_exceeded.ts missing"],
  ])("fails closed for %s", (code, message) => {
    expect(normalizeRuntimeFailure(code, message)).toBeNull();
  });

  it("never treats credential or budget drift as target-quality evidence", () => {
    expect(runtimeFailureFeedsRouting("auth")).toBe(false);
    expect(runtimeFailureFeedsRouting("billing")).toBe(false);
    expect(runtimeFailureFeedsRouting("timeout")).toBe(true);
    expect(runtimeFailureFeedsRouting("model_not_found")).toBe(true);
  });
});

describe("runtime failover policy boundary", () => {
  const base = {
    lane: "build" as const,
    normalizedFailure: "timeout",
    pinned: false,
    controlPending: false,
    ambiguousSideEffect: false,
  };

  it("allows unattended normalized runtime failures without asking", () => {
    expect(failoverPolicyAllows(base)).toBe(true);
  });

  it("preserves batch locks while replacing provider locks", () => {
    bootstrapProviderMatrix();
    expect(resourceLocksAfterRuntimeFailover(
      ["batch:op-root:slot:0", "gpu:0"], "local", "openai",
    )).toEqual(["batch:op-root:slot:0"]);
    expect(resourceLocksAfterRuntimeFailover(
      ["batch:op-root:slot:0"], "openai", "local",
    )).toEqual(["batch:op-root:slot:0", "gpu:0"]);
  });

  it("defaults cross-runtime switching off and requires the exact persisted opt-in", () => {
    expect(runtimeFailoverEnabled(undefined)).toBe(false);
    expect(runtimeFailoverEnabled(false)).toBe(false);
    expect(runtimeFailoverEnabled(true)).toBe(true);
    const setting = FLIPPABLE_SETTINGS.find(entry => entry.field === "allowRuntimeFailover");
    expect(setting).toMatchObject({ runtime: false, broadcast: true });
    expect(setting?.validate.safeParse(true).success).toBe(true);
    expect(setting?.validate.safeParse("true").success).toBe(false);
    expect(BROADCAST_KEYS.has("allowRuntimeFailover")).toBe(true);
  });

  it("rejects a tampered exact descriptor before default-off recovery can requeue it", async () => {
    const tampered = {
      id: "op_failover_integrity_unit",
      lane: "background",
      runtimeDescriptor: {
        kind: "delegated-op",
        adapter: "provider-exact",
        provider: "local",
        credentialProvider: "local",
        authSource: "sentinel",
        model: "tampered-model",
        runtime: "openai-compat",
        target: { kind: "local-config", endpointFingerprint: "a".repeat(64) },
        integrity: { scheme: "hmac-sha256-v1", mac: "tampered" },
      },
    } as Op;

    await expect(attemptRuntimeFailover(tampered, "http_503"))
      .rejects.toThrow("delegated runtime integrity check failed");
  });

  it.each([
    [{ lane: "interactive" as const }, "interactive lane"],
    [{ normalizedFailure: null }, "unknown failure"],
    [{ pinned: true }, "explicit target pin"],
    [{ controlPending: true }, "user control"],
    [{ ambiguousSideEffect: true }, "ambiguous side effect"],
  ])("blocks crossing on %s", (override, _label) => {
    expect(failoverPolicyAllows({ ...base, ...override })).toBe(false);
  });
});

describe("the automatic switching setting", () => {
  const opId = "op_failover_setting_unit";
  let savedSettings: Record<string, unknown>;

  beforeEach(() => {
    savedSettings = { ...reloadSettings() };
    signIns.signedIn = new Set(["anthropic", "codex"]);
    signIns.asked = [];
  });
  afterEach(() => {
    unregisterAdapterForOp(opId);
    saveSettings(savedSettings);
    signIns.signedIn = new Set();
  });

  /** A running background job on Claude, with ChatGPT signed in as well. */
  async function runningBackgroundJob(): Promise<Op> {
    const { identity } = await resolveProviderRuntime("anthropic", "claude-sonnet-4-6", {
      apiKey: "fake-anthropic-sign-in", authSource: "oauth",
    });
    const op: Op = {
      id: opId,
      type: "research",
      task: "summarize the notes",
      contextPack: {
        task: { description: "summarize the notes", successCriteria: [], constraints: [], notWhatToRedo: [] },
        context: { recentTurns: [], referencedFiles: [], memoryHits: [], agentsRules: "" },
        capabilities: {},
        budget: { maxIterations: 10, maxTokens: 10_000, maxWallTimeMs: 10_000, maxSelfEditCalls: 1 },
        routing: { lane: "background" },
        secrets: { allowed: [] },
      },
      lane: "background",
      model: identity.model,
      retryPolicy: { maxRecoveryAttempts: 10, backoffMs: [1_000] },
      runtimeDescriptor: sealDelegatedRuntime(opId, { kind: "delegated-op", adapter: "provider-exact", ...identity }),
      ownerId: "owner",
      visibility: "private",
      status: "running",
      createdAt: new Date().toISOString(),
      attemptCount: 0,
    };
    expect(writeOpStrict(op)).toBe(true);
    return op;
  }

  it.each([
    ["never set", () => { expect(loadSettings()).not.toHaveProperty("allowRuntimeFailover"); }],
    ["turned off", () => { setSetting("allowRuntimeFailover", false); }],
  ])("keeps a failed job on its provider while %s, and moves the same job once turned on", async (_label, arrange) => {
    arrange();
    const op = await runningBackgroundJob();
    const recorded = readOp(opId);
    expect(recorded?.runtimeDescriptor).toMatchObject({ provider: "anthropic", model: "claude-sonnet-4-6" });

    await expect(attemptRuntimeFailover(op, "http_503")).resolves.toEqual({ kind: "ineligible" });
    expect(readOp(opId)).toEqual(recorded);
    expect(op.runtimeDescriptor).toEqual(recorded?.runtimeDescriptor);
    expect(signIns.asked).toEqual([]);

    setSetting("allowRuntimeFailover", true);
    const moved = await attemptRuntimeFailover(op, "http_503");
    expect(moved).toMatchObject({ kind: "switched", provider: "codex" });
    expect(readOp(opId)?.runtimeDescriptor).toMatchObject({ provider: "codex", credentialProvider: "codex" });
    expect(signIns.asked).toContain("codex");
  });
});

describe("runtime failover candidate eligibility", () => {
  it("requires every requested capability and measured context floor", () => {
    expect(targetMeetsRequirements({
      needsTools: true,
      needsVision: true,
      needsStreaming: true,
      needsJsonMode: true,
      needsLocalFiles: true,
      minimumContextTokens: 128_000,
    }, capable, true, "m")).toBe(true);
    for (const field of ["tools", "vision", "streaming", "jsonMode", "localFiles"] as const) {
      expect(targetMeetsRequirements({ [`needs${field[0].toUpperCase()}${field.slice(1)}`]: true }, {
        ...capable,
        [field]: "unknown",
      }, true, "m")).toBe(false);
    }
    expect(targetMeetsRequirements({ minimumContextTokens: 200_001 }, capable, true, "m")).toBe(false);
    // The measured request must fit the window less the reply's reserve.
    expect(targetMeetsRequirements({ requestTokens: 198_976 }, capable, true, "m")).toBe(true);
    expect(targetMeetsRequirements({ requestTokens: 198_977 }, capable, true, "m")).toBe(false);
    expect(targetMeetsRequirements({ requestTokens: 1 }, { ...capable, contextWindowTokens: null }, true, "m")).toBe(false);
  });

  it("enforces strict local-only and exact local certification", () => {
    expect(targetMeetsRequirements({ locality: "local-only" }, capable, true, "m")).toBe(false);
    const local = { ...capable, locality: "local" as const };
    expect(targetMeetsRequirements({ locality: "local-only" }, local, false, "m")).toBe(false);
    expect(targetMeetsRequirements({ locality: "local-only" }, local, true, "m")).toBe(true);
  });

  // Routing used the flat 1,024 reserve while the candidate's preflight keeps
  // its own (4,096 for a thinking model at 32k), so failover could pick a
  // model whose first send was then refused.
  it("never picks a candidate whose own reply reserve makes its preflight refuse", () => {
    const dir = mkdtempSync(join(tmpdir(), "lax-failover-reserve-"));
    try {
      const file = join(dir, "runtime.json");
      writeFileSync(file, JSON.stringify({
        kind: "ollama", id: "ollama@127.0.0.1:11434", label: "Ollama",
        endpoint: { baseUrl: "http://127.0.0.1:11434", origin: "auto" }, chatBaseUrl: "http://127.0.0.1:11434/v1",
        models: [{ id: "qwen3.6:27b", contextWindow: 32_768, tools: true }], refreshedAt: 1,
      }));
      restoreProjectedLocalRuntime(file);
      const local = { ...capable, contextWindowTokens: 32_768, locality: "local" as const };
      // Fits the window less the flat 1,024, but not less this model's 4,096.
      const requestTokens = 30_000;
      expect(assessRequestFit({
        windowTokens: 32_768, systemPrompt: "x".repeat(requestTokens * 3.5), tools: [], messages: [],
        outputReserveTokens: resolveOutputReserve("qwen3.6:27b", 32_768),
      }).verdict).toBe("too_big");
      expect(targetMeetsRequirements({ requestTokens }, local, true, "qwen3.6:27b")).toBe(false);
      expect(targetMeetsRequirements({ requestTokens: 28_000 }, local, true, "qwen3.6:27b")).toBe(true);
    } finally {
      invalidateLocalRuntimes();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects learned tool rejection even if older facts claimed support", () => {
    expect(targetMeetsRequirements({ needsTools: true }, {
      ...capable,
      tools: "unsupported",
      toolsRejected: true,
    }, true, "m")).toBe(false);
  });
});

describe("runtime failover budget matrix", () => {
  const open = {
    dailyBudgetUsd: 10,
    sessionBudgetUsd: 5,
    modelBudgetUsd: 3,
    todaySpent: 1,
    sessionSpent: 1,
    modelSpent: 1,
  };

  it("admits configured billable capacity and rejects each exhausted cap", () => {
    expect(candidateWithinBudget("env", "m", "s", open)).toBe(true);
    expect(candidateWithinBudget("env", "m", "s", { ...open, todaySpent: 10 })).toBe(false);
    expect(candidateWithinBudget("env", "m", "s", { ...open, sessionSpent: 5 })).toBe(false);
    expect(candidateWithinBudget("env", "m", "s", { ...open, modelSpent: 3 })).toBe(false);
  });

  it("requires an explicit positive cap before admitting a billable fallback", () => {
    const uncapped = {
      dailyBudgetUsd: 0,
      sessionBudgetUsd: 0,
      modelBudgetUsd: 0,
      todaySpent: 0,
      sessionSpent: 0,
      modelSpent: 0,
    };
    expect(candidateWithinBudget("env", "m", "s", uncapped)).toBe(false);
    expect(candidateWithinBudget("env", "m", "s", { ...uncapped, dailyBudgetUsd: 1 })).toBe(true);
  });

  it("does not invent API spend for subscription or local runtimes", () => {
    const exhausted = { ...open, todaySpent: 100, sessionSpent: 100, modelSpent: 100 };
    expect(candidateWithinBudget("oauth", "m", "s", exhausted)).toBe(true);
    expect(candidateWithinBudget("sentinel", "m", "s", exhausted)).toBe(true);
  });
});

describe("runtime failover durable state", () => {
  it("persists an exact candidate and monotonic cooldown revision", () => {
    const first = buildRuntimeFailoverState({
      phase: "cooldown",
      currentTargetIdentity: "target-b",
      candidateTargetIdentity: "target-b",
      attemptedTargetIdentities: ["target-a", "target-b", "target-b"],
      normalizedFailure: "timeout",
      retryNotBefore: "2026-07-20T12:00:00.000Z",
      priorRevision: 4,
    });
    expect(first).toEqual(expect.objectContaining({
      phase: "cooldown",
      currentTargetIdentity: "target-b",
      candidateTargetIdentity: "target-b",
      attemptedTargetIdentities: ["target-a", "target-b"],
      revision: 5,
    }));
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
  });

  it("keeps exhausted candidates waiting and isolates concurrent operations", () => {
    const opA = buildRuntimeFailoverState({
      phase: "waiting", currentTargetIdentity: "a", candidateTargetIdentity: null,
      attemptedTargetIdentities: ["a", "b"], normalizedFailure: "overloaded",
      retryNotBefore: "2026-07-20T12:01:00.000Z",
    });
    const opB = buildRuntimeFailoverState({
      phase: "waiting", currentTargetIdentity: "x", candidateTargetIdentity: null,
      attemptedTargetIdentities: ["x"], normalizedFailure: "timeout",
      retryNotBefore: "2026-07-20T12:02:00.000Z",
    });
    opA.attemptedTargetIdentities.push("c");
    expect(opB.attemptedTargetIdentities).toEqual(["x"]);
    expect(opA.candidateTargetIdentity).toBeNull();
  });

  it("survives restart cooldown and reopens an exhausted epoch for eventual recovery", () => {
    const state = buildRuntimeFailoverState({
      phase: "waiting", currentTargetIdentity: "b", candidateTargetIdentity: null,
      attemptedTargetIdentities: ["a", "b", "c"], normalizedFailure: "timeout",
      retryNotBefore: "2026-07-20T12:01:00.000Z",
      priorRevision: 2,
    });
    const restarted = JSON.parse(JSON.stringify(state));
    expect([...attemptedTargetsForEpoch("b", restarted, Date.parse("2026-07-20T12:00:59.000Z"))])
      .toEqual(["a", "b", "c"]);
    expect([...attemptedTargetsForEpoch("b", restarted, Date.parse("2026-07-20T12:01:00.000Z"))])
      .toEqual(["b"]);
  });

  it("drops provider-native continuation state only across the exact failover boundary", () => {
    const prior = { adapterName: "old", adapterVersion: "1", providerPayload: { cursor: "old" } };
    expect(providerStateAcrossRuntimeBoundary(true, prior)).toBeUndefined();
    expect(providerStateAcrossRuntimeBoundary(false, prior)).toBe(prior);
  });

  it("rejects a restart boundary that does not match the signed exact target", () => {
    const descriptor = {
      kind: "delegated-op", adapter: "provider-exact", provider: "xai",
      credentialProvider: "xai", authSource: "oauth", model: "grok-4.5",
      runtime: "openai-compat",
      target: { kind: "provider-registry", endpointFingerprint: "a".repeat(64) },
      integrity: { scheme: "hmac-sha256-v1", mac: "b".repeat(64) },
    } as ExactDelegatedRuntimeDescriptor;
    const identity = JSON.stringify(["xai", "grok-4.5", "provider-registry", "a".repeat(64)]);
    const state = buildRuntimeFailoverState({
      phase: "cooldown", currentTargetIdentity: identity, candidateTargetIdentity: identity,
      attemptedTargetIdentities: [identity], normalizedFailure: "timeout",
      retryNotBefore: "2026-07-20T12:01:00.000Z",
    });
    expect(isRuntimeFailoverBoundary({ canonical: { runtimeFailover: state } } as Op, descriptor)).toBe(true);
    state.currentTargetIdentity = "different";
    expect(isRuntimeFailoverBoundary({ canonical: { runtimeFailover: state } } as Op, descriptor)).toBe(false);
  });
});
