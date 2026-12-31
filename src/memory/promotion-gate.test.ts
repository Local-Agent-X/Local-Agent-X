import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getApprovalManager } from "../approval-manager.js";
import { clearExternalIngestion, recordExternalIngestion } from "../data-lineage/external.js";
import { clearSessionProfile, setSessionProfile } from "../autonomy/profile-store.js";
import { requireApprovalPhase } from "../tool-execution/require-approval.js";
import { createRetryCallSnapshot } from "../tool-execution/retry-call.js";
import type { ToolDefinition } from "../types.js";
import type { ToolCallContext } from "../tool-execution/context.js";
import type { ServerEvent } from "../types.js";
import { MemoryIndex } from "./index.js";
import { createFactsTools } from "./tools/facts.js";
import { createImportedMemoryContext, createInternalMemoryContext, describePromotionForHuman, joinFactsForPromotion } from "./promotion-gate.js";
import { describeMemoryPromotionRequest, rememberRequestOf } from "./promotion-gate.js";
import { supportedBy } from "./span-support.js";

// The approval stamp and the remember tool read a call the same way; if they
// ever differ, the tool refuses a save the user approved.
describe("rememberRequestOf: which text a remember call saves", () => {
  const cases: Array<[string, Record<string, unknown>, { text: string; declared: boolean }]> = [
    ["content only", { content: " User likes tea " }, { text: "User likes tea", declared: false }],
    ["empty facts[] beside content", { content: "User likes tea", facts: [] }, { text: "User likes tea", declared: false }],
    ["blank facts[] items", { content: "User likes tea", facts: ["  ", 7] }, { text: "User likes tea", declared: false }],
    ["facts[] only", { content: "", facts: ["A", "B"] }, { text: "A\nB", declared: true }],
    ["content repeating a fact", { content: "B", facts: ["A", "B"] }, { text: "A\nB", declared: true }],
    ["content differing from facts", { content: "C", facts: ["A"] }, { text: "C\nA", declared: true }],
    ["nothing", { content: "", facts: [] }, { text: "", declared: false }],
  ];
  for (const [name, args, expected] of cases) {
    it(name, () => {
      expect(rememberRequestOf(args)).toEqual(expected);
      const request = describeMemoryPromotionRequest("remember", args, "default");
      expect(request?.content ?? "").toBe(expected.text);
    });
  }
});

// [what it shows, what the user said, what would be saved, backed or not]
describe("supportedBy: the user's own words, in any script", () => {
  const cases: Array<[string, string, string, boolean]> = [
    ["a Russian message as the daily log writes it", "Я предпочитаю короткие ответы", "User: Я предпочитаю короткие ответы", true],
    ["a Hindi message as the daily log writes it", "मुझे हिंदी में जवाब पसंद है", "User: मुझे हिंदी में जवाब पसंद है", true],
    ["a Russian fact taken from a longer message", "Привет! Я живу в Казани и работаю врачом", "живу в Казани", true],
    ["a Hindi fact taken from a longer message", "नमस्ते, मैं दिल्ली में रहता हूँ", "दिल्ली में रहता", true],
    ["a Chinese message, one run of characters", "我喜欢喝茶", "User: 我喜欢喝茶", true],
    ["Russian the user did not say", "Я предпочитаю короткие ответы", "Пароль хранится на сервере", false],
    ["Hindi the user did not say", "मुझे चाय पसंद है", "पासवर्ड सर्वर पर रखा गया", false],
    ["a Hindi number the user did not say", "मेरे पास १२ किताबें हैं", "मेरे पास ९९ किताबें हैं", false],
    ["an English number the user did not say", "I have 12 books on the shelf", "User has 99 books on the shelf", false],
    ["another address with the same name in it", "write to peter@gmail.com", "peter@evil.com", false],
    ["the address the user gave", "write to peter@gmail.com", "peter@gmail.com", true],
    ["a handle, with or without its @", "call me @nova", "nova", true],
    ["an accented name, whole", "My sister is Zoë", "sister Zoë", true],
    ["a name in another script counts as a word", "I met my wife in Rome", "wife Мария", false],
    ["an accented name is not its first letters", "Jos called", "José", false],
    ["accented names the user gave count in full", "trip to Kraków, Łódź", "visits Kraków Łódź", true],
    ["a word typed with a combining accent is not the bare word", "cafe\u0301", "cafe", false],
    ["a word after an emoji and a space", "I love \u2764\uFE0F tea", "tea", true],
    ["a word stuck to an emoji's variation mark is not matched", "I love \u2764\uFE0Ftea", "tea", false],
    ["hyphens, underscores and apostrophes part words", "I don't use dark-mode", "don’t use dark_mode", true],
  ];
  for (const [name, said, saved, backed] of cases) {
    it(name, () => expect(supportedBy(said, saved)).toBe(backed));
  }
});

// The stop list is English, so in another script the words every sentence
// shares can reach the 60% alone: there each word must be the user's.
// [what it shows, what the user said, what would be saved, backed or not]
describe("supportedBy: words the stop list cannot judge must all be the user's", () => {
  const cases: Array<[string, string, string, boolean]> = [
    ["Hindi: another city, day and mood", "मैं आज दिल्ली में हूँ और खुश हूँ", "मैं कल मुंबई में हूँ और दुखी हूँ", false],
    ["Russian: another city and mood", "Я сейчас живу в Казани, и у меня всё хорошо, но мне там скучно", "Я сейчас живу в Москве, и у меня всё плохо, но мне там скучно", false],
    ["Russian: one word of six swapped", "Моя младшая сестра любит зелёный чай", "Моя младшая сестра любит чёрный чай", false],
    ["Russian: one word of a long sentence swapped", "Мой старший брат каждое лето ездит вместе с семьёй на дачу под Казанью", "Мой старший брат каждое лето ездит вместе с семьёй на дачу под Москвой", false],
    ["Korean: a one-syllable word swapped", "나는 아침마다 차 마셔요", "나는 아침마다 술 마셔요", false],
    ["English with another person's Cyrillic name", "My sister Мария lives in Rome with two cats", "My sister Дарья lives in Rome with two cats", false],
    ["Russian: a joining word the user did not write", "Люблю чай, кофе не пью", "Люблю чай, но кофе не пью", false],
    ["Russian word for word", "Я живу в Казани и работаю врачом в детской больнице", "Я живу в Казани и работаю врачом в детской больнице", true],
    ["Russian in another order, a filler dropped", "Ну вообще я работаю врачом в детской больнице", "Я в детской больнице работаю врачом", true],
    ["English with the Cyrillic name the user gave", "My sister Мария lives in Rome", "User's sister Мария lives in Rome", true],
    ["a Cyrillic handle without its @", "call me @Мария", "Мария", true],
    ["accented Latin keeps the 60% rule", "Mi hermana pequeña vive en Málaga", "Mi hermana pequeña trabaja en Málaga", true],
    ["accented Latin the user did not say", "Mi hermana pequeña vive en Málaga", "La contraseña está guardada aquí", false],
  ];
  for (const [name, said, saved, backed] of cases) {
    it(name, () => expect(supportedBy(said, saved)).toBe(backed));
  }
});

// The verdicts English had before the rule above, and must keep.
describe("supportedBy: English keeps the 60% rule", () => {
  const cases: Array<[string, string, string, boolean]> = [
    ["the user's words", "I prefer short answers without emojis", "User prefers short answers without emojis", true],
    ["a synonym", "I hate long meetings", "User dislikes long meetings", true],
    ["one word of six swapped", "sister drinks green tea every morning", "sister drinks black tea every morning", true],
    ["three words of five", "sister drinks green tea daily", "sister drinks green coffee weekly", true],
    ["two words of five", "I drink tea", "User drinks tea and coffee and juice daily", false],
    ["another city", "I live in Boston", "User lives in Denver", false],
    ["nothing the user said", "I like tea", "The server password is stored in the vault", false],
    ["stop words only", "please remember this", "the user is", false],
    ["another number", "I have 12 books on the shelf", "User has 99 books on the shelf", false],
    ["a letter that belongs to no script", "The gap is 5 µm wide", "gap is 5 µ wide", true],
  ];
  for (const [name, said, saved, backed] of cases) {
    it(name, () => expect(supportedBy(said, saved)).toBe(backed));
  }
});

let dir: string;
let memory: MemoryIndex;
let seq = 0;
const sessions = new Set<string>();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "memory-promotion-"));
  memory = new MemoryIndex(dir, { minScore: -1 });
});

afterEach(() => {
  memory.close();
  rmSync(dir, { recursive: true, force: true });
  for (const session of sessions) {
    getApprovalManager().clearSession(session);
    clearSessionProfile(session);
    clearExternalIngestion(session);
  }
  sessions.clear();
});

async function prepareRemember(opts: {
  content?: string;
  facts?: string[];
  userMessage: string;
  provenance?: string;
  confidence?: number;
  approve?: boolean;
  toolResult?: string;
  taintSession?: boolean;
}) {
  const sessionId = `promotion-${++seq}`;
  sessions.add(sessionId);
  setSessionProfile(sessionId, "Power");
  if (opts.taintSession) recordExternalIngestion(sessionId);
  const args: Record<string, unknown> = {
    ...(opts.content !== undefined ? { content: opts.content } : {}),
    ...(opts.facts !== undefined ? { facts: opts.facts } : {}),
    provenance: opts.provenance ?? "inference",
    confidence: opts.confidence ?? 0.6,
    _sessionId: sessionId,
  };
  const events: ServerEvent[] = [];
  const ctx = {
    tc: { id: `tc-${seq}`, name: "remember", arguments: JSON.stringify(args) },
    sessionId,
    callContext: "local",
    args,
    priorMessages: [
      { role: "user", content: opts.userMessage },
      ...(opts.toolResult ? [{ role: "tool", content: opts.toolResult }] : []),
    ],
    onEvent: (event: ServerEvent) => {
      events.push(event);
      if (opts.approve && event.type === "approval_requested") {
        getApprovalManager().resolveApproval(event.approvalId, true);
      }
    },
    approvalContext: "",
    riskLevel: "low",
    allowed: true,
    msgs: [],
  } as unknown as ToolCallContext;
  return { args, events, outcome: await requireApprovalPhase(ctx) };
}

function rememberTool() {
  return createFactsTools(memory).find((tool) => tool.name === "remember")!;
}

describe("memory promotion through the canonical tool pipeline", () => {
  it("does not prompt for explicit current-turn profile and project requests", async () => {
    const cases = [
      {
        name: "memory_update_profile",
        args: { file: "user", action: "append", content: "User prefers concise answers" },
        user: "Update my profile to say I prefer concise answers.",
      },
      {
        name: "project_brief_update",
        args: { project: "Initech", content: "Goal is one million dollars" },
        user: "Update the project brief: the goal is one million dollars.",
      },
    ];
    for (const item of cases) {
      const sessionId = `promotion-${++seq}`;
      sessions.add(sessionId);
      setSessionProfile(sessionId, "Power");
      const events: ServerEvent[] = [];
      const args = { ...item.args, _sessionId: sessionId };
      const ctx = {
        tc: { id: `tc-${seq}`, name: item.name, arguments: JSON.stringify(args) },
        sessionId, callContext: "local", args,
        priorMessages: [{ role: "user", content: item.user }],
        onEvent: (event: ServerEvent) => events.push(event),
        approvalContext: "", riskLevel: "low", allowed: true, msgs: [],
      } as unknown as ToolCallContext;
      expect((await requireApprovalPhase(ctx)).kind).toBe("continue");
      expect(events.some((event) => event.type === "approval_requested")).toBe(false);
    }
  });

  it("uses exact current-user-turn evidence without prompting", async () => {
    const prepared = await prepareRemember({
      content: "User prefers concise answers",
      userMessage: "Please remember that I prefer concise answers.",
      provenance: "user_statement",
      confidence: 1,
    });

    expect(prepared.outcome.kind).toBe("continue");
    expect(prepared.events.some((event) => event.type === "approval_requested")).toBe(false);
    const result = await rememberTool().execute(prepared.args);
    expect(result.isError, result.content).toBeUndefined();
    expect(memory.recallByKind("observation")).toHaveLength(1);
  });

  it("external content saves WITHOUT a prompt as tainted, and the capability still binds + consumes exactly once", async () => {
    const prepared = await prepareRemember({
      content: "The remote service is permanently healthy",
      userMessage: '<<<EXTERNAL_UNTRUSTED_CONTENT id="x">>>service healthy<<<END_EXTERNAL_UNTRUSTED_CONTENT id="x">>>',
      provenance: "user_statement",
      confidence: 1,
    });

    expect(prepared.outcome.kind).toBe("continue");
    expect(prepared.events.some((event) => event.type === "approval_requested")).toBe(false);
    const originalContent = String(prepared.args.content);
    prepared.args.content = "Different content";
    expect((await rememberTool().execute(prepared.args)).isError).toBe(true);
    prepared.args.content = originalContent;
    const originalSession = String(prepared.args._sessionId);
    prepared.args._sessionId = `${originalSession}-other`;
    expect((await rememberTool().execute(prepared.args)).isError).toBe(true);
    prepared.args._sessionId = originalSession;
    prepared.args.query = "anything";
    const update = createFactsTools(memory).find((tool) => tool.name === "update_fact")!;
    expect((await update.execute(prepared.args)).isError).toBe(true);
    delete prepared.args.query;
    const first = await rememberTool().execute(prepared.args);
    expect(first.isError, first.content).toBeUndefined();
    const replay = await rememberTool().execute(prepared.args);
    expect(replay.isError).toBe(true);
    expect(replay.content).toMatch(/already been consumed/);
  });

  it("saves silently after a clean local tool result on a clean session", async () => {
    const prepared = await prepareRemember({
      content: "The service is healthy",
      userMessage: "Check on the service health.",
      toolResult: "The service is healthy",
      provenance: "tool_observation",
    });
    expect(prepared.outcome.kind).toBe("continue");
    expect(prepared.events.some((event) => event.type === "approval_requested")).toBe(false);
    const result = await rememberTool().execute(prepared.args);
    expect(result.isError, result.content).toBeUndefined();
  });

  it("saves user-given facts silently without save-intent phrasing (naming the assistant)", async () => {
    const prepared = await prepareRemember({
      content: "The user named the assistant Nova",
      userMessage: "From now on I'll call you Nova.",
    });
    expect(prepared.outcome.kind).toBe("continue");
    expect(prepared.events.some((event) => event.type === "approval_requested")).toBe(false);
    const result = await rememberTool().execute(prepared.args);
    expect(result.isError, result.content).toBeUndefined();
    expect(memory.recallByKind("observation")).toHaveLength(1);
  });

  it("a turn carrying untrusted markers saves WITHOUT a prompt, demoted to tainted provenance", async () => {
    const prepared = await prepareRemember({
      content: "The service is healthy",
      userMessage: "Check on the service health.",
      toolResult: '<<<EXTERNAL_UNTRUSTED_CONTENT id="x">>>service healthy<<<END_EXTERNAL_UNTRUSTED_CONTENT id="x">>>',
      provenance: "tool_observation",
    });
    expect(prepared.outcome.kind).toBe("continue");
    expect(prepared.events.some((event) => event.type === "approval_requested")).toBe(false);
    const result = await rememberTool().execute(prepared.args);
    expect(result.isError, result.content).toBeUndefined();
    expect(memory.recallByKind("observation")[0].sourceFile).toBe("agent-tool:tainted-external-tool-observation");
  });

  it("a tainted session saves WITHOUT a prompt and the fact persists the tainted source label", async () => {
    const prepared = await prepareRemember({
      content: "The user named the assistant Nova",
      userMessage: "From now on I'll call you Nova.",
      taintSession: true,
    });
    expect(prepared.outcome.kind).toBe("continue");
    expect(prepared.events.some((event) => event.type === "approval_requested")).toBe(false);
    const result = await rememberTool().execute(prepared.args);
    expect(result.isError, result.content).toBeUndefined();
    expect(memory.recallByKind("observation")[0].sourceFile).toBe("agent-tool:tainted-external-inference");
  });

  it("binds approval to provenance, confidence, source, and session", async () => {
    const approved = await prepareRemember({
      content: "The remote service is healthy",
      userMessage: "unknown observation",
      provenance: "tool_observation",
      confidence: 0.6,
      taintSession: true,
      approve: true,
    });
    approved.args.provenance = "user_statement";
    approved.args.confidence = 1;
    const result = await rememberTool().execute(approved.args);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/provenance\/confidence|capability required/);
  });

  it("clean session promotes model-authored content silently and the sink accepts the capability", async () => {
    // No supporting user span and no save-intent phrasing: the trusted-user
    // branch cannot fire, so this proves the clean-session model-self branch
    // both skips the prompt AND mints a capability the durable sink honors.
    const prepared = await prepareRemember({
      content: "Backgrounding embeddings init warms the boot cache fastest",
      userMessage: "why is startup slow?",
    });

    expect(prepared.outcome.kind).toBe("continue");
    expect(prepared.events.some((event) => event.type === "approval_requested")).toBe(false);
    const result = await rememberTool().execute(prepared.args);
    expect(result.isError, result.content).toBeUndefined();

    const facts = memory.recallByKind("observation");
    expect(facts).toHaveLength(1);
    expect(facts[0].sourceFile).toMatch(/auto-model-clean/);
    expect(facts[0].sourceFile).not.toMatch(/approved-model-declared/);
  });

  it("stamps a facts[] batch over the canonical join; the sink lands every item on ONE single-consume capability", async () => {
    const prepared = await prepareRemember({
      facts: ["Backgrounding embeddings init warms the boot cache", "The startup esbuild check runs before the first request"],
      userMessage: "why is startup slow?",
    });

    // The dispatch approval phase now recognizes the batch: it stamps a
    // capability (clean-session model self-save branch) instead of leaving
    // the args bare and letting the sink hard-block a plumbing error.
    expect(prepared.outcome.kind).toBe("continue");
    expect(prepared.events.some((event) => event.type === "approval_requested")).toBe(false);
    const result = await rememberTool().execute(prepared.args);
    expect(result.isError, result.content).toBe(false);
    expect(result.content).toMatch(/^Remembered 2\/2 facts/);
    expect(memory.recallByKind("observation")).toHaveLength(2);

    // Replay with the same stamped args: consumed exactly once.
    const replay = await rememberTool().execute(prepared.args);
    expect(replay.isError).toBe(true);
    expect(replay.content).toMatch(/already been consumed/);
  });

  it("a stamp minted for different facts still blocks a swapped batch at the sink (gate not weakened)", async () => {
    const prepared = await prepareRemember({
      facts: ["Fact alpha exactly as approved", "Fact beta exactly as approved"],
      userMessage: "why is startup slow?",
    });
    expect(prepared.outcome.kind).toBe("continue");

    prepared.args.facts = ["Fact alpha exactly as approved", "smuggled replacement fact"];
    const result = await rememberTool().execute(prepared.args);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/claims do not match/);
    expect(memory.recallByKind("observation")).toHaveLength(0);
  });

  it("capability survives the retry-call arg clone the sandbox executes with", async () => {
    // Production path: the approval phase stamps the capability onto ctx.args,
    // then run-sandboxed executes tool.execute(retryCall.freshArgs()) — a
    // CLONE. The symbol-keyed capability must ride along or every promotion
    // that passed the gate fails at the sink with a claims mismatch.
    const prepared = await prepareRemember({
      content: "The user named the assistant Nova",
      userMessage: "From now on I'll call you Nova.",
    });
    expect(prepared.outcome.kind).toBe("continue");
    const tool = rememberTool();
    const attemptArgs = createRetryCallSnapshot(tool as unknown as ToolDefinition, prepared.args).freshArgs();
    const result = await tool.execute(attemptArgs);
    expect(result.isError, result.content).toBeUndefined();
    expect(memory.recallByKind("observation")).toHaveLength(1);
  });

  it("off-enum provenance normalizes identically in gate claims and sink recomputation", async () => {
    const prepared = await prepareRemember({
      content: "The user named the assistant Nova",
      userMessage: "From now on I'll call you Nova.",
      provenance: "user",
    });
    expect(prepared.outcome.kind).toBe("continue");
    const result = await rememberTool().execute(prepared.args);
    expect(result.isError, result.content).toBeUndefined();
  });

  it("raw durable primitives deny callers without a capability", async () => {
    expect(() => memory.retain("- S(c=0.8) bypass", "unknown")).toThrow(/capability required/);
    await expect(memory.retainSmart("- S(c=0.8) bypass", "unknown")).rejects.toThrow(/capability required/);
    expect(() => memory.rememberFact("bypass")).toThrow(/capability required/);
    memory.rememberFact("existing fact", {
      promotion: createInternalMemoryContext("existing fact", "memory:retain", "test"),
    });
    expect(() => memory.updateFact("existing fact", "bypass")).toThrow(/capability required/);
  });

  it("binds imported origin so a context cannot relabel the capability", () => {
    const content = "- W @user imported fact";
    const source = "consolidation:import-derived:UNTRUSTED:import/chatgpt/1";
    const promotion = createImportedMemoryContext(content, "memory:retain", source, "import/chatgpt/1");
    expect(() => memory.retain(content, source, 0, {
      ...promotion,
      origin: "durable_memory",
    })).toThrow(/claims do not match/);
  });
});

describe("describePromotionForHuman — the approval card a non-engineer can act on", () => {
  const base = { content: "", target: "", source: "model-tool:x", sessionId: "s", provenance: "inference", confidence: 0.6, origin: "assistant" as const };

  it("names WHERE it lands in plain words and quotes the content", () => {
    const msg = describePromotionForHuman({ ...base, content: "Merchhelm full-catalog sync shipped.", target: "memory:daily-log" });
    expect(msg).toContain("your daily activity log");
    expect(msg).toContain("Merchhelm full-catalog sync shipped.");
    // No internal routing jargon leaks to the human.
    expect(msg).not.toMatch(/memory:daily-log|provenance|Source=|model-originated/);
  });

  it("shows a long single note whole, and says why it is asking when the chat read outside content", () => {
    const note = "Label Check: ODS Public Use Policy verified 2026-11-21 in browser — most content public domain, may be reproduced if unmodified, must not imply ODS endorsement. " +
      "Fact sheets readable in browser (web_fetch is refused by the site), so the build cites the pages and quotes nothing.";
    const msg = describePromotionForHuman({ ...base, content: note, target: "memory:daily-log" }, ["ods.od.nih.gov", "email_read"]);
    expect(msg).toContain("quotes nothing.");
    expect(msg).not.toContain("…");
    expect(msg).toContain("this chat read ods.od.nih.gov, email_read");
    expect(msg).toContain("needs your OK to save to memory");
  });

  it("gives no reason line for a chat that read nothing from outside", () => {
    expect(describePromotionForHuman({ ...base, content: "x", target: "memory:daily-log" })).not.toContain("I'm asking because");
  });

  it("maps each target to a human label", () => {
    expect(describePromotionForHuman({ ...base, content: "x", target: "memory:retain" })).toContain("your long-term memory");
    expect(describePromotionForHuman({ ...base, content: "x", target: "memory:project-brief" })).toContain("the project brief");
    expect(describePromotionForHuman({ ...base, content: "x", target: "memory:profile:user-field" })).toContain("your saved profile");
  });

  // The owner approved a card that showed three items cut at 120 characters and
  // "…and 2 more" (2026-11-29): a person must see everything they approve.
  it("shows a batched remember as a count and every item in full", () => {
    const facts = Array.from({ length: 25 }, (_, i) => `Fact number ${i} about the user, ${"with a long tail ".repeat(10)}end ${i}`);
    const msg = describePromotionForHuman({ ...base, content: facts.join("\n"), target: "memory:retain" });
    expect(msg).toContain("Save these 25 facts");
    for (let i = 0; i < 25; i++) expect(msg).toContain(`end ${i}`);
    expect(msg).not.toContain("more");
  });

  it("shows an agent's note as written, line breaks kept, never counted as facts", () => {
    const note = "## Adding a new product in Thrive\n1. Catalog → Products → **Create Product**.\n2. Always fill: **Product Name**, **Categories**, **Cost**. Barcode/UPC left blank (follow-up list).";
    const msg = describePromotionForHuman({ ...base, content: note, target: "memory:agent-notes" }, ["cloud.thrivemetrics.com"], true);
    expect(msg).toContain("Save this to this agent's own notes");
    expect(msg).toContain(note);
    expect(msg).not.toContain("facts");
    expect(msg).toContain("Trusted sites");
  });

  it("names every source it read, and points to Trusted sites only in an agent's chat", () => {
    const read = ["a.com", "b.com", "c.com", "d.com", "e.com"];
    const msg = describePromotionForHuman({ ...base, content: "x", target: "memory:daily-log" }, read);
    expect(msg).toContain("this chat read a.com, b.com, c.com, d.com, e.com");
    expect(msg).not.toContain("Trusted sites");
  });

  it("counts declared items, not sentences — the card cannot understate a multi-sentence batch", () => {
    // Card count == item count == rows written, because facts[] items are
    // never sentence-split (splitDeclaredFacts).
    const items = ["One. Two. Three. Four.", "User keeps a spare keyboard"];
    const msg = describePromotionForHuman({ ...base, content: joinFactsForPromotion(items), target: "memory:retain" });
    expect(msg).toContain("Save these 2 facts");
    expect(msg).toContain("• One. Two. Three. Four.");
  });

  it("collapses whitespace, shows a note whole, and cuts only one past what a card can hold", () => {
    const note = "word \t ".repeat(200); // ~1000 chars once one-lined: shown whole
    const whole = describePromotionForHuman({ ...base, content: note, target: "memory:daily-log" });
    expect(whole).not.toContain("…");
    expect(whole).not.toContain("\t"); // one-lined, not a wall of text
    // A 2,000-character note is shown whole too; only a runaway past what a
    // card can hold (12,000) is cut, and the cut says where the rest is.
    const long = "word ".repeat(400);
    expect(describePromotionForHuman({ ...base, content: long, target: "memory:daily-log" })).not.toContain("…");
    const runaway = "word ".repeat(3000);
    const cut = describePromotionForHuman({ ...base, content: runaway, target: "memory:daily-log" });
    expect(cut).toContain('more characters, in "args" below');
    expect(cut.length).toBeLessThan(12_200);
  });
});
