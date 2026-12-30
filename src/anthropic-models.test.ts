// Locks the Claude Sonnet 5 wiring. The load-bearing invariant is the
// adaptive-thinking gate: Sonnet 5 rejects budget_tokens/temperature with a
// 400, and the Anthropic request layer keys off anthropicUsesAdaptiveThinking
// to pick the request shape. If that regex ever drops sonnet-5, every Sonnet 5
// call 400s in production while unit-per-module tests stay green.

import { describe, it, expect } from "vitest";
import { normalizeAnthropicModel, anthropicBindsThinkingToHistory, anthropicUsesAdaptiveThinking, anthropicThinkingOffMode, anthropicMaxOutputTokens, anthropicEffortLevels, resolveAnthropicEffort, planAnthropicReasoning } from "./anthropic-models.js";
import { classifyModel } from "./model-tiers.js";
import { PROVIDERS } from "./providers/registry.js";
import { lookupContextWindow } from "./context-manager/model-windows.js";

describe("Claude Sonnet 5 wiring", () => {
  it("uses the adaptive-thinking request shape (the 400 guard)", () => {
    expect(anthropicUsesAdaptiveThinking("claude-sonnet-5")).toBe(true);
    expect(anthropicUsesAdaptiveThinking("anthropic/claude-sonnet-5")).toBe(true);
    expect(anthropicUsesAdaptiveThinking("claude-sonnet-5[1m]")).toBe(true);
  });

  it("does NOT misclassify sonnet-4-x as adaptive via the sonnet-5 rule", () => {
    expect(anthropicUsesAdaptiveThinking("claude-sonnet-4-5")).toBe(false);
  });

  it("normalizes aliases to the canonical id", () => {
    expect(normalizeAnthropicModel("claude-sonnet-5")).toBe("claude-sonnet-5");
    expect(normalizeAnthropicModel("anthropic/claude-sonnet-5")).toBe("claude-sonnet-5");
    expect(normalizeAnthropicModel("claude-sonnet-5[1m]")).toBe("claude-sonnet-5");
    expect(normalizeAnthropicModel("Claude-Sonnet-5")).toBe("claude-sonnet-5");
  });

  it("classifies as a strong tool-use tier", () => {
    expect(classifyModel("claude-sonnet-5")).toBe("strong");
  });
});

describe("Claude Opus 5 wiring", () => {
  it("uses the adaptive-thinking request shape (the 400 guard)", () => {
    expect(anthropicUsesAdaptiveThinking("claude-opus-5")).toBe(true);
    expect(anthropicUsesAdaptiveThinking("anthropic/claude-opus-5")).toBe(true);
    expect(anthropicUsesAdaptiveThinking("claude-opus-5[1m]")).toBe(true);
  });

  // The opus-5 branch sits next to opus-4-[678] in the same alternation, so the
  // regression to guard is opus-5 swallowing 4.5 (a legacy-shape model that
  // still needs budget_tokens/temperature) or the 4.x ids losing their shape.
  it("does NOT misclassify opus-4-5 as adaptive via the opus-5 rule", () => {
    expect(anthropicUsesAdaptiveThinking("claude-opus-4-5")).toBe(false);
  });

  it("keeps the 4.8/4.7 adaptive shape intact", () => {
    expect(anthropicUsesAdaptiveThinking("claude-opus-4-8")).toBe(true);
    expect(anthropicUsesAdaptiveThinking("claude-opus-4-7")).toBe(true);
  });

  it("normalizes aliases to the canonical id", () => {
    expect(normalizeAnthropicModel("claude-opus-5")).toBe("claude-opus-5");
    expect(normalizeAnthropicModel("anthropic/claude-opus-5")).toBe("claude-opus-5");
    expect(normalizeAnthropicModel("claude-opus-5[1m]")).toBe("claude-opus-5");
    expect(normalizeAnthropicModel("Claude-Opus-5")).toBe("claude-opus-5");
  });

  it("does not rewrite 4.8 — it is still an active model, not retired", () => {
    expect(normalizeAnthropicModel("claude-opus-4-8")).toBe("claude-opus-4-8");
  });

  it("classifies as a strong tool-use tier", () => {
    expect(classifyModel("claude-opus-5")).toBe("strong");
  });
});

// The disableThinking wire-shape map. Omission is NOT a universal off-switch:
// Opus 5 / Sonnet 5 run adaptive when `thinking` is omitted, so only the
// explicit disabled block turns thinking off there; Fable 5 / Mythos 5 reject
// even that (thinking is always on). If a model drifts to the wrong bucket,
// either requests 400 (disabled sent to Fable 5) or a latency-sensitive path
// silently pays thinking again (omission sent to Opus 5 / Sonnet 5).
describe("anthropicThinkingOffMode — per-model disableThinking wire shape", () => {
  it("always-on: Fable 5 / Mythos 5 cannot turn thinking off", () => {
    expect(anthropicThinkingOffMode("claude-fable-5")).toBe("always-on");
    expect(anthropicThinkingOffMode("anthropic/claude-fable-5")).toBe("always-on");
    expect(anthropicThinkingOffMode("claude-fable-5[1m]")).toBe("always-on");
    expect(anthropicThinkingOffMode("claude-mythos-5")).toBe("always-on");
  });

  it("disabled-block: Opus 5 / Sonnet 5 (omission = adaptive ON) and Opus 4.7/4.8 (documented explicit off)", () => {
    for (const m of ["claude-opus-5", "claude-sonnet-5", "claude-opus-4-7", "claude-opus-4-8"]) {
      expect(anthropicThinkingOffMode(m)).toBe("disabled-block");
    }
    expect(anthropicThinkingOffMode("claude-opus-5[1m]")).toBe("disabled-block");
    expect(anthropicThinkingOffMode("anthropic/claude-sonnet-5")).toBe("disabled-block");
  });

  it("omit: 4.6 generation and legacy models turn thinking off by leaving the param out", () => {
    for (const m of [
      "claude-opus-4-6", "claude-sonnet-4-6",
      "claude-opus-4-5", "claude-sonnet-4-5", "claude-haiku-4-5",
    ]) {
      expect(anthropicThinkingOffMode(m)).toBe("omit");
    }
  });

  // Same alternation-anchor regression guarded on anthropicUsesAdaptiveThinking:
  // claude-opus-4-5 must not be swallowed by the opus-5 branch.
  it("does NOT misclassify opus-4-5 via the opus-5 branch", () => {
    expect(anthropicThinkingOffMode("claude-opus-4-5")).toBe("omit");
  });
});

describe("anthropicMaxOutputTokens — per-model output ceiling (single source of truth)", () => {
  it("returns 128K for the current Opus/Sonnet/Fable tiers, incl. Opus 5", () => {
    for (const m of [
      "claude-opus-5", "claude-opus-4-8", "claude-opus-4-6",
      "claude-sonnet-5", "claude-sonnet-4-6", "claude-fable-5",
    ]) {
      expect(anthropicMaxOutputTokens(m)).toBe(128_000);
    }
  });

  it("returns 64K for Haiku 4.5 (the one current model with a lower cap)", () => {
    expect(anthropicMaxOutputTokens("claude-haiku-4-5")).toBe(64_000);
  });

  it("resolves aliases before looking up the ceiling", () => {
    expect(anthropicMaxOutputTokens("anthropic/claude-opus-5")).toBe(128_000);
    expect(anthropicMaxOutputTokens("claude-opus-5[1m]")).toBe(128_000);
    expect(anthropicMaxOutputTokens("Claude-Opus-5")).toBe(128_000);
  });

  it("falls back to the 8192 floor for unknown / pre-4.5 ids — never truncates worse than the old default", () => {
    expect(anthropicMaxOutputTokens("claude-opus-4-0")).toBe(8_192);
    expect(anthropicMaxOutputTokens("some-unknown-model-xyz")).toBe(8_192);
  });

  it("is never below the legacy 8192 for any input (regression: the fix must not lower a ceiling)", () => {
    for (const m of ["claude-opus-5", "claude-haiku-4-5", "claude-opus-4-0", "", "garbage"]) {
      expect(anthropicMaxOutputTokens(m)).toBeGreaterThanOrEqual(8_192);
    }
  });
});

// claude-sonnet-4-7 never existed: the Sonnet line went 4.5 → 4.6 → 5, and the
// 4.7/4.8 generation is Opus-only. The tables briefly listed it anyway, which
// made normalizeAnthropicModel MANUFACTURE the phantom runtime id from user
// input ("claude-sonnet-4.7" → "claude-sonnet-4-7" → wire 404) — the one thing
// the "normalization never invents a model" contract forbids. Pin its absence
// from every table, and pin that the registry catalog carries no phantom: every
// offered id is a runtime id with a real per-model output ceiling.
describe("phantom claude-sonnet-4-7 stays out of the model tables", () => {
  it("normalization passes the unknown id through untouched instead of inventing a runtime id", () => {
    expect(normalizeAnthropicModel("claude-sonnet-4-7")).toBe("claude-sonnet-4-7");
    expect(normalizeAnthropicModel("claude-sonnet-4.7")).toBe("claude-sonnet-4.7");
    expect(normalizeAnthropicModel("anthropic/claude-sonnet-4.7")).toBe("claude-sonnet-4.7");
  });

  it("gets the unknown-model output floor, not a real model's 128K ceiling", () => {
    expect(anthropicMaxOutputTokens("claude-sonnet-4-7")).toBe(8_192);
  });

  it("its real neighbors keep their ceilings (removal touched only the phantom)", () => {
    expect(anthropicMaxOutputTokens("claude-sonnet-4-6")).toBe(128_000);
    expect(anthropicMaxOutputTokens("claude-sonnet-4-5")).toBe(128_000);
  });

  it("the registry catalog never offered it, and every offered id is a real runtime id", () => {
    const catalog = PROVIDERS.anthropic.models;
    expect(catalog).not.toContain("claude-sonnet-4-7");
    for (const id of catalog) {
      expect(normalizeAnthropicModel(id)).toBe(id);
      expect(anthropicMaxOutputTokens(id)).toBeGreaterThan(8_192);
    }
  });
});

// output_config.effort — the third axis of the capability map. Two API facts
// are load-bearing: the parameter ERRORS outright on Sonnet 4.5 / Haiku 4.5,
// and `xhigh` did not exist before Opus 4.7. Both must be omissions, not 400s.
describe("anthropicEffortLevels — per-model output_config.effort support", () => {
  it.each(["claude-fable-5", "claude-mythos-5", "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-sonnet-5"])(
    "%s: accepts all five levels including xhigh",
    (model) => {
      expect(anthropicEffortLevels(model)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    },
  );

  it.each(["claude-opus-4-6", "claude-sonnet-4-6"])(
    "%s: no xhigh — that level arrived with Opus 4.7",
    (model) => {
      expect(anthropicEffortLevels(model)).toEqual(["low", "medium", "high", "max"]);
      expect(anthropicEffortLevels(model)).not.toContain("xhigh");
    },
  );

  it("opus-4-5: low/medium/high only", () => {
    expect(anthropicEffortLevels("claude-opus-4-5")).toEqual(["low", "medium", "high"]);
  });

  // The parameter is an ERROR on these — nothing is sendable.
  it.each(["claude-sonnet-4-5", "claude-haiku-4-5", "some-unknown-model"])(
    "%s: no effort support at all",
    (model) => {
      expect(anthropicEffortLevels(model)).toEqual([]);
    },
  );

  // Same anchored-alternation regression the adaptive/off-mode maps guard:
  // opus-4-5 must not be swallowed by the opus-5 or opus-4-[78] branches.
  it("opus-4-5 is not captured by the opus-5 / opus-4-[78] branches", () => {
    expect(anthropicEffortLevels("claude-opus-4-5")).not.toContain("max");
    expect(anthropicEffortLevels("claude-opus-5")).toContain("max");
  });

  it("resolves through aliases and the anthropic/ prefix", () => {
    expect(anthropicEffortLevels("anthropic/claude-opus-5")).toContain("xhigh");
    expect(anthropicEffortLevels("claude-opus-5[1m]")).toContain("xhigh");
  });
});

describe("resolveAnthropicEffort — what may actually go on the wire", () => {
  it("passes a supported level through unchanged", () => {
    expect(resolveAnthropicEffort("claude-opus-5", "low")).toBe("low");
    expect(resolveAnthropicEffort("claude-sonnet-5", "xhigh")).toBe("xhigh");
  });

  it("omits when the caller set nothing", () => {
    expect(resolveAnthropicEffort("claude-opus-5", undefined)).toBeUndefined();
  });

  it("omits (never 400s) on a model without effort support", () => {
    expect(resolveAnthropicEffort("claude-sonnet-4-5", "low")).toBeUndefined();
    expect(resolveAnthropicEffort("claude-haiku-4-5", "high")).toBeUndefined();
  });

  it("omits xhigh on the 4.6 generation but keeps the levels it does accept", () => {
    expect(resolveAnthropicEffort("claude-sonnet-4-6", "xhigh")).toBeUndefined();
    expect(resolveAnthropicEffort("claude-sonnet-4-6", "max")).toBe("max");
  });

  // OPUS 5 ONLY: "thinking: {type: 'disabled'} returns 400 when effort is
  // xhigh or max - it is accepted at high or below". The pair must be defused
  // by dropping effort, never by sending it and losing the turn.
  it("opus-5: drops xhigh/max when thinking is disabled, keeps high and below", () => {
    expect(resolveAnthropicEffort("claude-opus-5", "xhigh", true)).toBeUndefined();
    expect(resolveAnthropicEffort("claude-opus-5", "max", true)).toBeUndefined();
    expect(resolveAnthropicEffort("claude-opus-5", "high", true)).toBe("high");
    expect(resolveAnthropicEffort("claude-opus-5", "low", true)).toBe("low");
    expect(resolveAnthropicEffort("anthropic/claude-opus-5[1m]", "max", true)).toBeUndefined();
  });

  // The ceiling is NOT family-wide. The migration guide is explicit that
  // "Opus 4.8 accepts that combination", and Sonnet 5 / Opus 4.7 document
  // `disabled` with no effort qualifier. An over-broad ceiling would silently
  // downgrade effort on three models the API is perfectly happy with.
  it.each(["claude-sonnet-5", "claude-opus-4-7", "claude-opus-4-8"])(
    "%s: keeps xhigh/max alongside disabled thinking — no ceiling on this model",
    (model) => {
      expect(resolveAnthropicEffort(model, "xhigh", true)).toBe("xhigh");
      expect(resolveAnthropicEffort(model, "max", true)).toBe("max");
    },
  );

  it("leaves xhigh/max alone when thinking is NOT being disabled", () => {
    expect(resolveAnthropicEffort("claude-opus-5", "xhigh", false)).toBe("xhigh");
    expect(resolveAnthropicEffort("claude-opus-5", "max")).toBe("max");
  });

  // Fable 5 / Mythos 5 cannot disable thinking at all, so no ceiling applies —
  // the flag is already inert there and must not silently cost effort too.
  it("always-on models keep their effort even when disableThinking is set", () => {
    expect(resolveAnthropicEffort("claude-fable-5", "max", true)).toBe("max");
    expect(resolveAnthropicEffort("claude-mythos-5", "xhigh", true)).toBe("xhigh");
  });
});

// The model-conditional resolution. `effort: "low"` is a declarative SHORT-PATH
// request; each model expresses it with the lever it actually has. Deciding
// thinking and effort separately is what sent a voice turn down the legacy
// budget_tokens arm at max_tokens 600 — an unconditional 400.
describe("planAnthropicReasoning — one intent, per-model levers", () => {
  it("effort-capable model: adaptive stays on, effort rides output_config", () => {
    expect(planAnthropicReasoning("claude-opus-5", { effort: "low" }))
      .toEqual({ thinkingOff: false, effort: "low" });
    expect(planAnthropicReasoning("claude-sonnet-4-6", { effort: "low" }))
      .toEqual({ thinkingOff: false, effort: "low" });
  });

  // Every NON-ADAPTIVE model, including the default voice fast tier
  // (haiku 4.5). The only lever there is omitting `thinking`, which is what
  // disableThinking produced before effort existed — and it must NOT be
  // reported as lossy.
  //
  // claude-opus-4-5 is the row that matters: it is the ONE model where "has an
  // effort dial" and "uses adaptive thinking" disagree. Keying the short path
  // on the dial sent it down the legacy enabled+budget_tokens arm carrying an
  // effort field — a silent 400 at any max_tokens below 3000. The gate is
  // anthropicUsesAdaptiveThinking precisely so this row cannot come back.
  it.each(["claude-haiku-4-5", "claude-sonnet-4-5", "claude-opus-4-5"])(
    "%s: low effort becomes thinking-off, with no effort field and no warning",
    (model) => {
      expect(planAnthropicReasoning(model, { effort: "low" }))
        .toEqual({ thinkingOff: true });
    },
  );

  // Opus 4.5's dial is real per the reference and anthropicEffortLevels still
  // reports it — the plan declines to use it because the only request shape
  // this client builds for Opus 4.5 is the legacy one.
  it("opus-4-5 has a real effort dial that the plan deliberately declines", () => {
    expect(anthropicEffortLevels("claude-opus-4-5")).toEqual(["low", "medium", "high"]);
    expect(planAnthropicReasoning("claude-opus-4-5", { effort: "low" }).effort).toBeUndefined();
  });

  // Only `low` maps onto the thinking-off lever. Higher levels have no
  // faithful expression on a model with no effort dial — drop and warn rather
  // than invent a behavior change.
  it.each(["medium", "high", "xhigh", "max"] as const)(
    "haiku 4.5: %s effort is unexpressible — dropped, flagged, thinking untouched",
    (effort) => {
      expect(planAnthropicReasoning("claude-haiku-4-5", { effort }))
        .toEqual({ thinkingOff: false, unexpressibleEffort: effort });
    },
  );

  it.each(["medium", "high"] as const)(
    "opus-4-5: %s effort is dropped and flagged, not sent onto the legacy arm",
    (effort) => {
      expect(planAnthropicReasoning("claude-opus-4-5", { effort }))
        .toEqual({ thinkingOff: false, unexpressibleEffort: effort });
    },
  );

  it("disableThinking still turns thinking off on an effort-capable model", () => {
    expect(planAnthropicReasoning("claude-opus-5", { disableThinking: true }))
      .toEqual({ thinkingOff: true });
  });

  it("opus-5 ceiling: disabled + xhigh drops the effort and flags it", () => {
    expect(planAnthropicReasoning("claude-opus-5", { effort: "xhigh", disableThinking: true }))
      .toEqual({ thinkingOff: true, unexpressibleEffort: "xhigh" });
  });

  it("no intent at all leaves both knobs alone", () => {
    expect(planAnthropicReasoning("claude-opus-5", {})).toEqual({ thinkingOff: false });
    expect(planAnthropicReasoning("claude-haiku-4-5", {})).toEqual({ thinkingOff: false });
  });
});

// Claude Opus 5.5 (released 2026-09-22). The load-bearing invariant here is an
// ID COLLISION, not a capability: `claude-opus-5-5` starts with
// `claude-opus-5`, so every prefix rule in this file matched it by accident.
// normalizeAnthropicModel rewrote it to `claude-opus-5` outright — the turn
// would have run on the wrong model, billed at $5/$25 instead of $4/$20, and
// carried `thinking: {type: "disabled"}` to a model that rejects it with a 400.
// Nothing about that failure is visible in a unit test of any single function,
// which is why the collision is pinned end-to-end below.
describe("Claude Opus 5.5 wiring", () => {
  it("keeps its own identity — the dotted version is NOT a snapshot of opus-5", () => {
    expect(normalizeAnthropicModel("claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(normalizeAnthropicModel("anthropic/claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(normalizeAnthropicModel("claude-opus-5-5[1m]")).toBe("claude-opus-5-5");
    expect(normalizeAnthropicModel("claude-opus-5.5")).toBe("claude-opus-5-5");
    expect(normalizeAnthropicModel("Claude-Opus-5-5")).toBe("claude-opus-5-5");
  });

  // The other half of the same rule: a real DATED snapshot must still collapse
  // onto its base id, or every pinned id in saved settings stops resolving.
  it("still collapses dated snapshots onto the base id", () => {
    expect(normalizeAnthropicModel("claude-opus-5-20260601")).toBe("claude-opus-5");
    expect(normalizeAnthropicModel("claude-opus-5-5-20260922")).toBe("claude-opus-5-5");
    expect(normalizeAnthropicModel("claude-opus-4-8-20260501")).toBe("claude-opus-4-8");
  });

  it("uses the adaptive-thinking request shape (the 400 guard)", () => {
    expect(anthropicUsesAdaptiveThinking("claude-opus-5-5")).toBe(true);
    expect(anthropicUsesAdaptiveThinking("claude-opus-5-5[1m]")).toBe(true);
  });

  // The 400 this whole block exists to prevent: 5.5 dropped thinking-off
  // entirely, so inheriting Opus 5's "disabled-block" puts an outright-rejected
  // parameter on the wire for every turn that asks for low latency.
  it("cannot turn thinking off — always-on, NOT opus-5's disabled-block", () => {
    expect(anthropicThinkingOffMode("claude-opus-5-5")).toBe("always-on");
    expect(anthropicThinkingOffMode("claude-opus-5-5[1m]")).toBe("always-on");
    expect(anthropicThinkingOffMode("claude-opus-5")).toBe("disabled-block");
  });

  it("accepts all five effort levels", () => {
    expect(anthropicEffortLevels("claude-opus-5-5")).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  // Opus 5's xhigh/max ceiling exists only because Opus 5 ACCEPTS a disabled
  // block at effort <= high. On 5.5 thinking can't be disabled at all, so the
  // ceiling must not apply — inheriting it would silently downgrade effort.
  it("does not inherit opus-5's disabled+xhigh effort ceiling", () => {
    expect(resolveAnthropicEffort("claude-opus-5-5", "xhigh", true)).toBe("xhigh");
    expect(resolveAnthropicEffort("claude-opus-5-5", "max", true)).toBe("max");
    expect(resolveAnthropicEffort("claude-opus-5", "xhigh", true)).toBeUndefined();
    expect(planAnthropicReasoning("claude-opus-5-5", { effort: "xhigh", disableThinking: true }))
      .toEqual({ thinkingOff: true, effort: "xhigh" });
  });

  it("streams up to 128K output and holds a 1M context window", () => {
    expect(anthropicMaxOutputTokens("claude-opus-5-5")).toBe(128_000);
    expect(anthropicMaxOutputTokens("anthropic/claude-opus-5-5")).toBe(128_000);
    expect(lookupContextWindow("claude-opus-5-5")).toBe(1_000_000);
    expect(lookupContextWindow("claude-opus-5-5[1m]")).toBe(1_000_000);
  });

  it("classifies as a strong tool-use tier", () => {
    expect(classifyModel("claude-opus-5-5")).toBe("strong");
  });

  it("is selectable on the anthropic provider", () => {
    expect(PROVIDERS.anthropic.models).toContain("claude-opus-5-5");
  });

  it("leaves Opus 5 itself intact — it is legacy, not retired", () => {
    expect(normalizeAnthropicModel("claude-opus-5")).toBe("claude-opus-5");
    expect(anthropicMaxOutputTokens("claude-opus-5")).toBe(128_000);
    expect(PROVIDERS.anthropic.models).toContain("claude-opus-5");
  });
});

// The .1 tier collides with the same base-id rule as Opus 5.5. These ids aren't
// selectable in the UI, but a user can type one into the custom-model field,
// and the dated-snapshot fix would otherwise strand them on the 8K output floor.
describe("Fable 5.1 / Mythos 5.1 — same collision, same rule", () => {
  it("keeps its own identity rather than collapsing onto the .0 id", () => {
    expect(normalizeAnthropicModel("claude-fable-5-1")).toBe("claude-fable-5-1");
    expect(normalizeAnthropicModel("claude-mythos-5-1")).toBe("claude-mythos-5-1");
    expect(normalizeAnthropicModel("claude-fable-5")).toBe("claude-fable-5");
  });

  it("keeps the always-on shape and the 128K ceiling", () => {
    expect(anthropicThinkingOffMode("claude-fable-5-1")).toBe("always-on");
    expect(anthropicThinkingOffMode("claude-mythos-5-1")).toBe("always-on");
    expect(anthropicMaxOutputTokens("claude-fable-5-1")).toBe(128_000);
    expect(anthropicMaxOutputTokens("claude-mythos-5-1")).toBe(128_000);
  });
});

// Fable 5.2 (added 2026-11-09, when the weekly pricing recheck found it upstream).
describe("Fable 5.2 — its own id, the Fable request shape, the 128K ceiling", () => {
  it("keeps its identity and its dotted and [1m] aliases", () => {
    expect(normalizeAnthropicModel("claude-fable-5-2")).toBe("claude-fable-5-2");
    expect(normalizeAnthropicModel("claude-fable.5.2")).toBe("claude-fable-5-2");
    expect(normalizeAnthropicModel("claude-fable-5-2[1m]")).toBe("claude-fable-5-2");
  });

  it("never sends thinking off, and streams up to 128K", () => {
    expect(anthropicThinkingOffMode("claude-fable-5-2")).toBe("always-on");
    expect(anthropicMaxOutputTokens("claude-fable-5-2")).toBe(128_000);
  });
});

// Sonnet 5.5 and Haiku 5.5 (added 2026-10-26, when the weekly pricing recheck
// found them upstream). The rules are prefix patterns, so `sonnet-5` already
// matched `claude-sonnet-5-5` and put Sonnet 5's `thinking: {type: "disabled"}`
// on the wire — a 400 on Sonnet 5.5 — while Haiku 5.5 matched nothing and got
// the legacy budget_tokens shape, also a 400.
describe("Claude Sonnet 5.5 and Haiku 5.5 get their own request shape", () => {
  it("normalize to their own ids, never to Sonnet 5", () => {
    expect(normalizeAnthropicModel("claude-sonnet-5.5")).toBe("claude-sonnet-5-5");
    expect(normalizeAnthropicModel("claude-sonnet-5-5[1m]")).toBe("claude-sonnet-5-5");
    expect(normalizeAnthropicModel("claude-haiku-5.5")).toBe("claude-haiku-5-5");
    expect(normalizeAnthropicModel("claude-sonnet-5")).toBe("claude-sonnet-5");
  });

  it("both are adaptive-only with the full effort dial", () => {
    for (const m of ["claude-sonnet-5-5", "claude-haiku-5-5"]) {
      expect(anthropicUsesAdaptiveThinking(m), m).toBe(true);
      expect(anthropicEffortLevels(m), m).toEqual(["low", "medium", "high", "xhigh", "max"]);
      expect(anthropicMaxOutputTokens(m), m).toBe(128_000);
    }
  });

  it("Sonnet 5.5 never gets a disabled block; Haiku 5.5 does, but only at effort high or below", () => {
    expect(anthropicThinkingOffMode("claude-sonnet-5-5")).toBe("always-on");
    expect(anthropicThinkingOffMode("claude-sonnet-5")).toBe("disabled-block");
    expect(anthropicThinkingOffMode("claude-haiku-5-5")).toBe("disabled-block");
    expect(resolveAnthropicEffort("claude-haiku-5-5", "max", true)).toBeUndefined();
    expect(resolveAnthropicEffort("claude-haiku-5-5", "high", true)).toBe("high");
    expect(resolveAnthropicEffort("claude-haiku-5-5", "max", false)).toBe("max");
  });

  it("are offered with a window", () => {
    for (const m of ["claude-sonnet-5-5", "claude-haiku-5-5"]) {
      expect(PROVIDERS.anthropic.models, m).toContain(m);
      expect(lookupContextWindow(m), m).toBe(1_000_000);
    }
  });
});

// Opus 5.6 and Sonnet 5.6 (added 2026-12-21). Same id collision as the 5.5
// pair: unlisted, `^claude-opus-5` gave Opus 5.6 a `disabled` block it rejects.
describe("Claude Opus 5.6 and Sonnet 5.6 get their own request shape", () => {
  it.each(["opus", "sonnet"])("%s 5.6 keeps its own id through every alias", (family) => {
    const id = `claude-${family}-5-6`;
    for (const alias of [id, `anthropic/${id}`, `${id}[1m]`, `claude-${family}-5.6`, `${id}-20261215`]) {
      expect(normalizeAnthropicModel(alias), alias).toBe(id);
    }
  });

  it.each(["claude-opus-5-6", "claude-sonnet-5-6"])("%s is adaptive, always on, with the full effort dial", (m) => {
    expect(anthropicUsesAdaptiveThinking(m)).toBe(true);
    expect(anthropicThinkingOffMode(m)).toBe("always-on");
    expect(anthropicEffortLevels(m)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(resolveAnthropicEffort(m, "max", true)).toBe("max");
    expect(anthropicMaxOutputTokens(m)).toBe(128_000);
  });

  it("Opus 5.6 is the default on both Claude lanes", () => {
    expect(PROVIDERS.anthropic.defaultModel).toBe("claude-opus-5-6");
    expect(PROVIDERS["anthropic-api"].defaultModel).toBe("claude-opus-5-6");
  });

  it.each(["claude-opus-5-6", "claude-sonnet-5-6"])("%s is offered on both Claude lanes with a window", (m) => {
    expect(PROVIDERS.anthropic.models).toContain(m);
    expect(PROVIDERS["anthropic-api"].models).toContain(m);
    expect(lookupContextWindow(m)).toBe(1_000_000);
    expect(classifyModel(m)).toBe("strong");
  });
});

describe("models that read replayed thinking only behind unchanged rows", () => {
  it.each(["claude-fable-5-1", "claude-fable-5-2", "claude-mythos-5-2", "claude-opus-5-5", "claude-opus-5-6[1m]", "claude-sonnet-5-6", "claude-haiku-5-5"])("%s does", (m) => {
    expect(anthropicBindsThinkingToHistory(m)).toBe(true);
  });
  it.each(["claude-opus-5", "claude-fable-5", "claude-sonnet-5", "claude-opus-4-5", "claude-sonnet-4-6", "claude-haiku-4-5"])("%s does not", (m) => {
    expect(anthropicBindsThinkingToHistory(m)).toBe(false);
  });
});
