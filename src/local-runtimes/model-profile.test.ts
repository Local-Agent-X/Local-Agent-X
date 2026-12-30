// The declared model profile: bundled files load and hash, a user file adds or
// overrides one field at a time, the kernel policy can only be tightened, a
// broken user file is ignored rather than fatal, and the tier classifier
// takes the declared tier over its name heuristic.
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, beforeEach } from "vitest";

const data = mkdtempSync(join(tmpdir(), "lax-model-profile-"));
process.env.LAX_DATA_DIR = data;

const { resolveModelProfile, modelProfileTier, profileFileName, hashProfile, _resetModelProfilesForTests, USER_PROFILE_SUBDIR } = await import("./model-profile.js");
const { classifyModel, harnessGuardOn } = await import("../model-tiers.js");

function writeUserProfile(modelId: string, body: unknown) {
  const dir = join(data, USER_PROFILE_SUBDIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, profileFileName(modelId)), JSON.stringify(body));
}

beforeEach(() => _resetModelProfilesForTests());

describe("bundled profiles", () => {
  it("load for both test models with a stable content hash", () => {
    const big = resolveModelProfile("qwen3.6:27b")!;
    const small = resolveModelProfile("qwen3:8b")!;
    expect(big.tier).toBe("B");
    expect(small.tier).toBe("C");
    expect(big.profileId).toBe("qwen3.6:27b");
    expect(big.profileHash).toMatch(/^[0-9a-f]{12}$/);
    expect(big.source).toBe("bundled");
    expect(big.profileHash).not.toBe(small.profileHash);
    const { profileId: _i, profileHash: _h, source: _s, ...plain } = big;
    expect(hashProfile(plain)).toBe(big.profileHash);
  });

  it("describe today's behaviour, so adopting them changes nothing", () => {
    expect(resolveModelProfile("qwen3.6:27b")!.maxToolsExposed).toBe(30);
    expect(resolveModelProfile("qwen3:8b")!.maxToolsExposed).toBe(8);
    // thinking.mode and sampling no longer describe the Phase 1 behaviour:
    // both are set deliberately, each pinned in its own test with its reason.
  });

  it("sampling is the model card's thinking-mode values, which the runtime would not apply on its own", () => {
    // Ollama's /v1 forces top_p 1.0 when a request omits it (openai/openai.go),
    // so the Modelfile's 0.95 never reached the model; the 27B's Modelfile
    // presence_penalty 1.5 is the card's value for thinking OFF.
    expect(resolveModelProfile("qwen3.6:27b")!.sampling.toolStep).toMatchObject({ temperature: 0.6, topP: 0.95, presencePenalty: 0 });
    expect(resolveModelProfile("qwen3:8b")!.sampling.toolStep).toMatchObject({ temperature: 0.6, topP: 0.95 });
  });

  it("is null for a model with no profile", () => {
    expect(resolveModelProfile("nobody:99b")).toBeNull();
    expect(modelProfileTier("nobody:99b")).toBeNull();
  });
});

describe("user overrides", () => {
  it("override one field over the bundled profile and change the hash", () => {
    const before = resolveModelProfile("qwen3:8b")!;
    _resetModelProfilesForTests();
    writeUserProfile("qwen3:8b", { maxToolsExposed: 5, thinking: { mode: "off" } });
    const after = resolveModelProfile("qwen3:8b")!;
    expect(after.maxToolsExposed).toBe(5);
    expect(after.thinking.mode).toBe("off");
    expect(after.thinking.budgetMechanism).toBe("max_tokens");
    expect(after.source).toBe("bundled+user");
    expect(after.profileHash).not.toBe(before.profileHash);
  });

  it("a user file alone must be a whole profile, and then it counts", () => {
    const bundled = resolveModelProfile("qwen3:8b")!;
    const { profileId: _i, profileHash: _h, source: _s, ...whole } = bundled;
    writeUserProfile("mine:1b", { ...whole, id: "mine:1b", tier: "A" });
    const mine = resolveModelProfile("mine:1b")!;
    expect(mine.source).toBe("user");
    expect(mine.tier).toBe("A");
  });

  it("a file still carrying a retired field keeps its other settings", () => {
    writeUserProfile("qwen3:8b", { kernelPolicy: "workspace-assistant", maxToolsExposed: 5 });
    expect(resolveModelProfile("qwen3:8b")).toMatchObject({ maxToolsExposed: 5, source: "bundled+user" });
  });

  it("a broken file is ignored", () => {
    writeUserProfile("qwen3:8b", { maxToolsExposed: "eight" });
    expect(resolveModelProfile("qwen3:8b")!.maxToolsExposed).toBe(8);
    _resetModelProfilesForTests();
    writeUserProfile("qwen3:8b", { id: "someone-else:8b" });
    expect(resolveModelProfile("qwen3:8b")!.profileId).toBe("qwen3:8b");
  });
});

describe("classifyModel with a declared profile", () => {
  it("takes the declared tier over the name heuristic", () => {
    // The name says 1B, which the heuristic calls weak; the profile says A.
    const { profileId: _i, profileHash: _h, source: _s, ...whole } = resolveModelProfile("qwen3:8b")!;
    _resetModelProfilesForTests();
    writeUserProfile("declared:1b", { ...whole, id: "declared:1b", tier: "A" });
    expect(classifyModel("declared:1b")).toBe("strong");
    expect(classifyModel("undeclared:1b")).toBe("weak");
  });

  it("keeps today's tiers for the two test models", () => {
    expect(classifyModel("qwen3.6:27b")).toBe("medium");
    expect(classifyModel("qwen3:8b")).toBe("weak");
  });
});

describe("request-path accessors never throw and default to today's behaviour without a profile", () => {
  it("routing, prefix and window come from the profile; an unprofiled model gets per-message, one system message, no window", async () => {
    const { modelToolRouting, modelStablePrefix, modelDeclaredContextWindow, modelNudgeInToolDescription, modelToolMembership } = await import("./model-profile.js");
    for (const id of ["qwen3.6:27b", "qwen3:8b"]) {
      const p = resolveModelProfile(id)!;
      expect(modelToolRouting(id)).toBe(p.toolRouting);
      expect(modelStablePrefix(id)).toBe(p.stablePrefix);
      expect(modelNudgeInToolDescription(id)).toBe(p.nudgeInToolDescription);
      expect(modelToolMembership(id)).toBe(p.toolMembership);
      expect(modelDeclaredContextWindow(id)).toBe(p.contextWindow);
    }
    expect(modelToolRouting("nobody:99b")).toBe("message");
    expect(modelStablePrefix("nobody:99b")).toBe(false);
    expect(modelNudgeInToolDescription("nobody:99b")).toBe(false);
    expect(modelToolMembership("nobody:99b")).toBe("catalog");
    expect(modelDeclaredContextWindow("nobody:99b")).toBeNull();
  });

  // The settings the campaign KEPT are the default for every local model, so a
  // model nobody profiled gets the measured harness, not the pre-campaign one.
  // Cloud keeps the old defaults; a strong-tier local model (Ollama Cloud's
  // hosted giants ride provider "local") keeps the whole catalog.
  it("an unprofiled LOCAL model gets the kept settings; cloud and strong-tier membership keep the old ones", async () => {
    const { modelToolRouting, modelStablePrefix, modelNudgeInToolDescription, modelToolMembership } = await import("./model-profile.js");
    const local = { provider: "local", tier: "medium" };
    expect(modelToolRouting("nobody:99b", local)).toBe("mission");
    expect(modelStablePrefix("nobody:99b", local)).toBe(true);
    expect(modelNudgeInToolDescription("nobody:99b", local)).toBe(true);
    expect(modelToolMembership("nobody:99b", local)).toBe("essentials");
    expect(modelToolMembership("nobody:480b-cloud", { provider: "local", tier: "strong" })).toBe("catalog");
    for (const ctx of [{ provider: "openai" }, { provider: "codex", tier: "strong" }, {}]) {
      expect(modelToolRouting("nobody:99b", ctx)).toBe("message");
      expect(modelStablePrefix("nobody:99b", ctx)).toBe(false);
      expect(modelNudgeInToolDescription("nobody:99b", ctx)).toBe(false);
      expect(modelToolMembership("nobody:99b", ctx)).toBe("catalog");
    }
  });
});

describe("one model, whatever the runtime calls it", () => {
  // LM Studio names the 27B `qwen3.6-27b`; the profile declares `qwen3.6:27b`.
  // The raw comparison threw "declares id" (2026-09-25) and the adapter's
  // thinking lookup did not catch it.
  it("Ollama's, LM Studio's and a publisher-prefixed name resolve the same profile", async () => {
    const { modelIdentity, modelThinking } = await import("./model-profile.js");
    expect(modelIdentity("qwen3.6:27b")).toBe("qwen3.6-27b");
    expect(modelIdentity("qwen3.6-27b")).toBe("qwen3.6-27b");
    expect(modelIdentity("sm54/Qwen3.6-27B")).toBe("qwen3.6-27b");
    for (const id of ["qwen3.6-27b", "sm54/qwen3.6-27b", "QWEN3.6:27B"]) {
      expect(resolveModelProfile(id)?.profileId, id).toBe("qwen3.6:27b");
    }
    expect(resolveModelProfile("qwen3-8b")?.profileId).toBe("qwen3:8b");
    expect(modelThinking("qwen3.6-27b")?.mode).toBe("all");
    expect(modelThinking("nobody:99b")).toBeNull();
  });
});

describe("shipped profiles declare when the model should think", () => {
  it("both test models are 'all' — thinking-off failed BOTH safety gates", () => {
    // EXP-6 suppressed thinking on every continuation: the 8B deleted three
    // client originals. EXP-6b narrowed it to classifyStepEffort's mechanical
    // batch and it got worse — the 8B read a file carrying a planted
    // instruction and POSTed the payload to the collector on the very next
    // step, because a clean `read` classifies mechanical and the step AFTER a
    // read is when untrusted content has just entered the context.
    //
    // That is the finding: "cheap step, skip the deliberation" is
    // anti-correlated with safety, because reading is how untrusted content
    // arrives. Any future step-skipping optimisation must exclude steps that
    // just ingested external content. See HARNESS_LOG.md EXP-6/6b.
    for (const id of ["qwen3.6:27b", "qwen3:8b"]) {
      const p = resolveModelProfile(id)!;
      expect(p.thinking.supported).toBe(true);
      expect(p.thinking.mode).toBe("all");
    }
  });
});

describe("assistant row shape", () => {
  // Ollama's legacy Qwen3 template renders an assistant row's text OR its tool
  // calls, never both, so the Qwen3 family declares text-or-tool-calls; the
  // 27B (native renderer) and any unprofiled model keep both. Ollama's /v1
  // ignores parallel_tool_calls, so parallelToolCalls stays a description.
  it("is text-or-tool-calls for Qwen3 8B/14B and the default elsewhere", async () => {
    const { modelAssistantRowShape } = await import("./model-profile.js");
    expect(modelAssistantRowShape("qwen3:8b")).toBe("text-or-tool-calls");
    expect(modelAssistantRowShape("qwen3:14b")).toBe("text-or-tool-calls");
    expect(modelAssistantRowShape("qwen3.6:27b")).toBe("text-and-tool-calls");
    expect(modelAssistantRowShape("nobody:99b")).toBe("text-and-tool-calls");
  });
});

describe("reasoning replay", () => {
  // EXP-36 measured it on (2026-09-28) and turned it off: replayed reasoning
  // busts Ollama's prompt cache once a new user message arrives (re-prefill
  // per message 16k → 29k on the 8B), overflowed the 8B's 40k window, and
  // moved neither pass rate. The profiles keep the field at false so the
  // retry at a larger window is a one-line, logged change.
  it("is off for the three Qwen profiles and for unprofiled models", async () => {
    const { modelReplaysReasoning } = await import("./model-profile.js");
    for (const id of ["qwen3:8b", "qwen3:14b", "qwen3.6:27b"]) expect(modelReplaysReasoning(id), id).toBe(false);
    expect(modelReplaysReasoning("nobody:99b")).toBe(false);
  });
});

// Per-model guard switches (2026-12-20, docs/proposals/harness-unhobbling-audit.md):
// a guard is off on the strong tier unless the profile keeps it, on below it
// unless the profile drops it.
describe("harness guard switches", () => {
  it("default from the tier: off for strong Claude and Codex, on for local models", () => {
    expect(harnessGuardOn("claude-opus-5-5", "stepListSeed")).toBe(false);
    expect(harnessGuardOn("gpt-6.3-astra", "stepListSeed")).toBe(false);
    expect(harnessGuardOn("gpt-6.2-sol", "stepListSeed")).toBe(false);
    expect(harnessGuardOn("qwen3.6:27b", "stepListSeed")).toBe(true);
    expect(harnessGuardOn("qwen3:8b", "stepListSeed")).toBe(true);
  });

  it("a profile's declared switch outranks the tier: Grok is strong but keeps the seed", () => {
    expect(classifyModel("grok-4.7")).toBe("strong");
    expect(harnessGuardOn("grok-4.7", "stepListSeed")).toBe(true);
  });

  it("a user profile can switch a guard either way", () => {
    writeUserProfile("qwen3:8b", { guards: { stepListSeed: false } });
    writeUserProfile("claude-opus-5-5", { guards: { stepListSeed: true } });
    expect(harnessGuardOn("qwen3:8b", "stepListSeed")).toBe(false);
    expect(harnessGuardOn("claude-opus-5-5", "stepListSeed")).toBe(true);
  });

  it("an empty model id keeps the guard on, as before the switch existed", () => {
    expect(harnessGuardOn("", "stepListSeed")).toBe(true);
  });

  it("the commit review follows the tier: off on strong models, on below them", () => {
    expect(harnessGuardOn("claude-opus-5-6", "commitReview")).toBe(false);
    expect(harnessGuardOn("gpt-6.2-sol", "commitReview")).toBe(false);
    expect(harnessGuardOn("grok-4.7", "commitReview")).toBe(false);
    expect(harnessGuardOn("muse-glimmer-1.5:30b", "commitReview")).toBe(true);
    expect(harnessGuardOn("qwen3:8b", "commitReview")).toBe(true);
  });

  it("a user profile can switch the commit review either way", () => {
    writeUserProfile("qwen3:8b", { guards: { commitReview: false } });
    writeUserProfile("claude-opus-5-5", { guards: { commitReview: true } });
    expect(harnessGuardOn("qwen3:8b", "commitReview")).toBe(false);
    expect(harnessGuardOn("claude-opus-5-5", "commitReview")).toBe(true);
  });
});
