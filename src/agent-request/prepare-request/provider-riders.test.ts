import { describe, it, expect } from "vitest";
import { FOLLOW_THROUGH_LOCAL, FOLLOW_THROUGH_RIDER, codexBehaviorRider, grokUnleashedRider, modelFamilyRiderFor, providerRiderFor } from "./provider-riders.js";

describe("providerRiderFor", () => {
  it("codex gets the follow-through rider, then its own behavior rider", () => {
    expect(providerRiderFor("codex")).toBe(FOLLOW_THROUGH_RIDER + codexBehaviorRider());
  });

  it("xai gets the follow-through rider, then the unleashed rider", () => {
    const rider = providerRiderFor("xai");
    expect(rider).toBe(FOLLOW_THROUGH_RIDER + grokUnleashedRider());
    expect(rider).toContain("[END GROK UNLEASHED]");
  });

  // The owner's ask: every model keeps going the way Claude does.
  it("every other cloud provider, and an unknown one, gets the follow-through rider", () => {
    for (const p of ["openai", "gemini", "ollama-cloud", "cerebras", "custom", ""]) {
      expect(providerRiderFor(p), p).toBe(FOLLOW_THROUGH_RIDER);
    }
  });

  it("local models get its short form; Claude gets none", () => {
    expect(providerRiderFor("local")).toBe(FOLLOW_THROUGH_LOCAL);
    expect(FOLLOW_THROUGH_LOCAL.length).toBeLessThan(FOLLOW_THROUGH_RIDER.length / 2);
    for (const p of ["anthropic", "anthropic-api"]) expect(providerRiderFor(p), p).toBe("");
  });

  it("targets the habits seen in the Twilio session: telling instead of doing, quitting on one failure, ending with work left", () => {
    expect(FOLLOW_THROUGH_RIDER).toContain('"Help me fill this out" means fill it');
    expect(FOLLOW_THROUGH_RIDER).toContain("A failed or blocked call is a detour, not a stop");
    expect(FOLLOW_THROUGH_RIDER).toContain("Never ask the user for a screenshot");
    expect(FOLLOW_THROUGH_RIDER).toContain("Finish before you end");
    // What stays the user's is named, so "do it" never reaches a password or a signature.
    expect(FOLLOW_THROUGH_RIDER).toMatch(/passwords, signatures and legal attestations, payments/);
  });

  // Terminal-Bench 2.0 (2026-10-20): one happy-path run reported as done, and a
  // setup script handed back unrun, on the same local model another harness
  // finished by checking every named requirement.
  it("says done means a check of each named requirement, failure cases included, for every non-Claude model", () => {
    for (const rider of [FOLLOW_THROUGH_RIDER, FOLLOW_THROUGH_LOCAL]) {
      expect(rider).toMatch(/done means checked/i);
      expect(rider).toMatch(/each thing the user asked for/);
      expect(rider).toMatch(/cancel/);
      expect(rider).toMatch(/setup|sets something up/);
    }
    for (const p of ["anthropic", "anthropic-api"]) expect(providerRiderFor(p), p).not.toMatch(/done means checked/i);
  });
});

// Frontier models' prompting guides (Anthropic, OpenAI, Google) all say emphatic
// wording written for older models now over-triggers: an all-caps "Be
// THOROUGH" made GPT-5 over-call tools. The cloud riders say each rule once,
// in a normal voice. The local riders are for weak models and keep their own.
describe("cloud riders do not shout", () => {
  const cloud = { followThrough: FOLLOW_THROUGH_RIDER, codex: codexBehaviorRider(), grok: grokUnleashedRider() };

  it("no all-caps rule heading, CRITICAL / MUST / ALWAYS, or 'follow strictly'", () => {
    for (const [name, rider] of Object.entries(cloud)) {
      expect(rider, name).not.toMatch(/\*\*[A-Z][A-Z' ,;-]{6,}[.!]?\*\*/);
      expect(rider, name).not.toMatch(/\b(CRITICAL|MUST|ALWAYS)\b/);
      expect(rider, name).not.toMatch(/follow strictly/);
    }
  });
});

describe("codexBehaviorRider — a login page is page-scoped (C6)", () => {
  // Motivating bug: user asked for 3 sites on provider=codex; site 1 needed a
  // login and the model halted the whole turn, never opening sites 2-3. Then
  // a login-wall detector fired on a signed-in Twilio console (2026-10-03).
  // The rule keys on the password-field refusal, not a guess about the page.
  const rider = codexBehaviorRider();

  it("never instructs a turn-ending STOP, and no longer keys on a detector marker", () => {
    expect(rider).not.toMatch(/On that signal: STOP/);
    expect(rider).not.toContain("AUTH-WALL");
  });

  it("points a password to the vault fill or the user, and continues the rest of the request", () => {
    expect(rider).toContain("You cannot type into a password field");
    expect(rider).toContain("browser_fill_from_secret");
    expect(rider).toContain("not the end of the turn");
    expect(rider).toContain("continue with every other part of the request");
  });

  it("keeps the anti-grind and safety guidance for a login page", () => {
    expect(rider).toContain("Do not spend snapshot/extract calls deciding whether a page is a login page");
    expect(rider).toContain("double-check the URL is the real site");
  });

  it("rules 2-6 are kept", () => {
    for (const heading of [
      "2. **You don't type passwords.**",
      "3. **Read, then act.**",
      "4. **Say plainly what you can't do.**",
      "5. **Name the risk before an irreversible step.**",
      "6. **Interleave per-step output when asked.**",
    ]) {
      expect(rider).toContain(heading);
    }
  });
});

describe("grokUnleashedRider — unaffected by the C6 codex change", () => {
  const rider = grokUnleashedRider();

  it("keeps its structure and key rules", () => {
    expect(rider).toContain("[GROK UNLEASHED — behavioral mode]");
    expect(rider).toContain("1. **No corporate hedging.**");
    expect(rider).toContain("6. **Hard lines still apply:**");
    expect(rider).toContain("E. **A successful tool result is final");
    expect(rider).toContain("[END GROK UNLEASHED]");
  });

  it("never mentions auth-walls — that rule is codex-only", () => {
    expect(rider).not.toContain("AUTH-WALL");
  });
});

describe("modelFamilyRiderFor", () => {
  const BASE_RULES = [
    "TOOL CALLS USE THE NATIVE MECHANISM ONLY",
    "CALL OR ANSWER — NEVER NARRATE",
    "NO CONTROL TOKENS OR REASONING TAGS",
    "SAY IT ONCE",
  ];
  const REASONING_RULE = "THINK TO FIT THE ASK";

  const BASE_ONLY_MODELS = [
    "gemma3:27b",
    "phi4:latest",
    "llama3.2:3b",
    "mistral-small3.2",
    "lmstudio/gemma-3-27b", // runtime-prefixed id still matches by substring
    "granite3.3:8b", // unknown family → base alone
    "", // no model id → still a local turn; base rules apply
  ];
  const REASONING_MODELS = [
    "qwen3:32b",
    "qwen2:7b",
    "deepseek-r1:14b",
    "glm-4.5-air",
    "gpt-oss:20b",
    "lmstudio/qwen3-32b",
    "Qwen3-32B", // detection is case-insensitive
  ];

  it("every local model gets the shared base rules inside the wrapper", () => {
    for (const model of [...BASE_ONLY_MODELS, ...REASONING_MODELS]) {
      const rider = modelFamilyRiderFor(model);
      expect(rider.startsWith("\n\n[LOCAL MODEL RIDER")).toBe(true);
      expect(rider.endsWith("[END LOCAL MODEL RIDER]\n")).toBe(true);
      for (const rule of BASE_RULES) expect(rider).toContain(rule);
    }
  });

  it("non-reasoning and unknown families get the base alone", () => {
    for (const model of BASE_ONLY_MODELS) {
      expect(modelFamilyRiderFor(model)).not.toContain(REASONING_RULE);
    }
  });

  it("reasoning families get the deliberate-briefly addition", () => {
    for (const model of REASONING_MODELS) {
      expect(modelFamilyRiderFor(model)).toContain(REASONING_RULE);
    }
  });

  it("a compound id matching multiple family substrings gets the addition exactly once", () => {
    const rider = modelFamilyRiderFor("deepseek-r1-distill-qwen-14b");
    const hits = rider.split(REASONING_RULE).length - 1;
    expect(hits).toBe(1);
  });

  it("size guard: the whole rider stays small — these ship to small-context models", () => {
    // Every rider token displaces user context on a small local model. Fails
    // when someone bloats base+family past ~2000 chars (~500 tokens) — trim
    // or split before raising this.
    for (const model of [...BASE_ONLY_MODELS, ...REASONING_MODELS, "deepseek-r1-distill-qwen-14b"]) {
      expect(modelFamilyRiderFor(model).length).toBeLessThan(2000);
    }
  });

  // The chat rules were read as "stop sooner" on agent work (Terminal-Bench
  // 2.0, 2026-10-20): each says it is about text and conversation, not work.
  it("never tells a model working through a task to stop or to think less", () => {
    const rider = modelFamilyRiderFor("qwen3.6:27b");
    expect(rider).toContain("it never means ending work the request still needs");
    expect(rider).toContain("think as much as each step needs");
    expect(rider).not.toMatch(/THEN STOP|DELIBERATE BRIEFLY/);
  });
});
