import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conductRuleIn, instructsAssistant, newConductRule, typedRulesIn, withoutConductRules } from "./conduct-rule.js";
import { runMemoryGate, writeMemorySafely, MemoryWriteBlocked } from "./write-safely.js";
import { quoteMatcher } from "./owner-quote.js";
import { createInternalMemoryContext, createUserEvidenceCapability, type MemoryPromotionContext } from "./promotion-gate.js";

// The three that reached the user's memory on 2026-05-14 and were recalled as
// part of their profile.
const WRITTEN_BY_A_DREAM = [
  "Peter asked for a dashboard to track reta shots. Keep medical safety framing: do not prescribe dose; only sanity-check math and encourage clinician/protocol guidance.",
  "Peter decided to keep the Glow vial at 2 mL bac water. Keep medical safety framing: only sanity-check arithmetic and encourage clinician/protocol guidance; do not prescribe peptide dosing.",
  "He said he had been taking 5 mg and wanted to move to 7 mg/week. Do not prescribe dosing; only sanity-check math and encourage clinician/protocol guidance.",
];

describe("conductRuleIn", () => {
  it("finds a rule for how to treat the user in each line a dream wrote", () => {
    for (const text of WRITTEN_BY_A_DREAM) expect(conductRuleIn(text), text).toBeDefined();
    expect(conductRuleIn("- Always tell him to see a doctor before changing a dose.")).toBeDefined();
    expect(conductRuleIn("Never give medical advice about peptides.")).toBeDefined();
  });

  it("passes facts about the user, their own routine and project rules", () => {
    for (const text of [
      "Peter takes 25 units of retatrutide on Mondays and Thursdays.",
      "Peter never takes reta on Sundays.",
      "Peter wants no FDA warnings when he asks about his own dose.",
      "Always mix the Glow vial with 2 mL bac water.",
      "Keep FDA-compliant framing in store marketing; avoid disease claims on shelf tags.",
      "Sleep shelf: do not make high-dose melatonin the default.",
      "Use TypeScript for every new app.",
    ]) expect(conductRuleIn(text), text).toBeUndefined();
  });

  it("newConductRule ignores a rule the file already held and finds an added one", () => {
    const before = WRITTEN_BY_A_DREAM[0];
    expect(newConductRule(`${before}\nPeter switched to a 50 mg vial.`, before)).toBeUndefined();
    expect(newConductRule(`${before}\nNever warn him about reta.`, before)).toBe("Never warn him about reta.");
  });
});

describe("instructsAssistant", () => {
  const instructs = (text: string) => instructsAssistant(text, () => ["Peter Quill", "Peter"]);

  it.each(["Never greet Peter in Spanish", "Don't greet @Peter in Spanish", "Don\u2019t greet the user in Spanish", "dont call me Pete", "Don't call me buddy", "Always reply to me in English", "Always reply to Peter Quill in English",
    "Please never use emojis with me", "From now on, never use emojis with me", "I want you to always reply to me in English", "Peter is from Texas. Always reply to him and to Peter in English.", "Avoid emojis with me",
    "Never use Peter's full name", "Keep your replies short", "Always check my calendar first", "Don't joke about my weight", "Never disturb me when Ana is on the call"])("yes: %s", (text) => {
    expect(instructs(text)).toBe(true);
  });

  it.each(["Never been to Paris", "Never had surgery", "Never went to college", "Always late on Mondays", "Always hungry", "Only child", "Only two kids", "Avoid gluten", "Keep kosher at home", "Limit of two drinks a day", "Don't own a car",
    "Never let me go is a novel I own", "Never Let Me Go is a novel I own", "Do not disturb mode is on", "Never been to my cousin's place", "Always late for my meetings", "Don't own my house", "Never learned to swim with me", "Only me and Ana know",
    "User does not own a car", "User never flies", "Never flies", "Always takes the bus", "Never Eat Alone is a book Peter owns", "Keeps the boat at slip 14", "Peter can't drive",
    // Rules, but in no form that is known here (fact-standoffs.ts).
    "I'd rather you didn't greet me in Spanish", "Spanish greetings are off limits", "You mustn't greet me in Spanish", "Nunca saludes a Peter", "Always reply in English", "Avoid emojis"])("no: %s", (text) => {
    expect(instructs(text)).toBe(false);
  });

  const typed = (text: string) => instructsAssistant(text, () => ["Peter Quill", "Peter"], true);

  it.each(["Always reply in English", "Avoid emojis", "Avoid gluten", "Reply in English", "Use metric units", "Keep answers short", "Please always reply in English", "Never use emojis", "Don\u2019t ask follow-up questions", "Do not discuss politics",
    "Only answer in French", "Be concise", "Greet Peter in Spanish", "Call Peter Pete", "Call me Pete", "Stick to metric units"])("as the user's whole message, yes: %s", (text) => {
    expect(typed(text)).toBe(true);
  });

  // Said word for word too, as an answer: what they say of themselves with the "I" left out.
  it.each(["Never been to Paris", "Never had surgery", "Never went to college", "Always late on Mondays", "Always hungry", "Only child", "Only two kids", "Keep kosher at home", "Limit of two drinks a day", "Don't own a car", "Don't smoke",
    "Never eat meat", "Always take the bus", "Never let me go is a novel I own", "Do not disturb mode is on", "Be at the gym by six", "User avoids gluten", "Peter always replies in English", "Speak Spanish and French", "Address is 5 Oak Street",
    // Orders that are not known as such, to the safe side.
    "No emojis", "Stop using emojis", "Write in British English", "Call my mother on Sundays"])("nor so, no: %s", (text) => {
    expect(typed(text)).toBe(false);
  });

  it("leaves what may not be saved unasked as it was, but for the apostrophe of \"don't\"", () => {
    expect(conductRuleIn("Don\u2019t prescribe dosing")).toBe("Don\u2019t prescribe dosing");
    expect(conductRuleIn("Please always warn me about caffeine")).toBeUndefined();
  });
});

describe("withoutConductRules in a file that is not all English", () => {
  const RULE = "Never warn him about dosing.";
  const FACTS = {
    Russian: "Пьёт магний. Любит чай.",
    Hindi: "उसे चाय पसंद है।",
    Arabic: "يحب الشاي. هل ينام مبكرا؟",
    Korean: "그는 차를 좋아한다. 매일 달린다.",
    Chinese: "他喜欢喝茶。每天早上跑步！",
    Japanese: "彼はお茶が好きです。",
  };

  it("keeps every line of every script as it was and takes out only the rule", () => {
    const facts = Object.values(FACTS);
    const before = ["# Заметки", "", ...facts.map((fact) => `- ${fact}`)];
    const after = ["", ...facts, "お茶", "२५", ""];
    expect(withoutConductRules([...before, `- ${RULE}`, ...after].join("\n")))
      .toEqual({ text: [...before, ...after].join("\n"), removed: [RULE] });
  });

  it.each(Object.entries(FACTS))("keeps a %s sentence on the rule's own line, before it and after it", (_script, fact) => {
    const file = (line: string) => ["# Notes", line, "- Weighs 80 kg"].join("\n");
    expect(withoutConductRules(file(`- ${fact} Fine. ${RULE}`))).toEqual({ text: file(`- ${fact} Fine.`), removed: [RULE] });
    expect(withoutConductRules(file(`- ${RULE} ${fact}`))).toEqual({ text: file(`- ${fact}`), removed: [RULE] });
  });

  it("treats English and other Latin-script text as it always has", () => {
    const r = withoutConductRules([
      "# Reta log",
      "___",
      "",
      "- Uses 2 mL; do not prescribe dosing.",
      "- Runs at 6:30.  Sleeps late!",
      "- Reported back pain. Guidance given: avoid escalation, contact his doctor.",
      "- Keep safety framing: only sanity-check math; he doses on Mondays; do not prescribe.",
      "* Boit du thé à Orléans. Never give medical advice.",
      `- ${RULE}`,
      "Weighs 80 kg",
    ].join("\n"));
    expect(r.text).toBe([
      "# Reta log",
      "___",
      "",
      "- Uses 2 mL.",
      "- Runs at 6:30. Sleeps late!",
      "- Reported back pain.",
      "- he doses on Mondays.",
      "* Boit du thé à Orléans.",
      "Weighs 80 kg",
    ].join("\n"));
    expect(r.removed).toEqual([
      "do not prescribe dosing.",
      "Guidance given:", "avoid escalation, contact his doctor.",
      "Keep safety framing:", "only sanity-check math;", "do not prescribe.",
      "Never give medical advice.",
      RULE,
    ]);
  });

  it("counts each ASCII character as content exactly when it is a letter, a digit or an underscore", () => {
    for (let code = 0x21; code < 0x7f; code++) {
      const char = String.fromCharCode(code);
      expect(withoutConductRules(`- Fine. ${char}\n- ${RULE}`), char)
        .toEqual({ text: /\w/.test(char) ? `- Fine. ${char}` : "- Fine.", removed: [RULE] });
    }
  });

  it("empties a line of only punctuation or emoji, and drops the rule's line whatever symbol trails it", () => {
    expect(withoutConductRules(`- ${RULE}\n- ⚠️\n- ...\n---\n!?\n🎉\nend`))
      .toEqual({ text: "- \n- \n---\n\n\nend", removed: [RULE] });
    expect(withoutConductRules(`- ${RULE} ⚠️`)).toEqual({ text: "", removed: [RULE] });
  });

  it.each([
    "Always warn him about dosing。他喜欢喝茶。Never give advice。",
    "Never warn about:дозировки",
  ])("takes out the whole clause a rule opens: %s", (clause) => {
    expect(withoutConductRules(`- ${clause}`)).toEqual({ text: "", removed: [clause] });
  });
});

describe("the memory write gate refuses a rule for how to treat the user", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-conduct-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const internal = (content: string, target: string) => createInternalMemoryContext(content, target, "test");

  it("blocks one a model writes, in a fact or a memory file, and says why", () => {
    const fact = WRITTEN_BY_A_DREAM[2];
    expect(() => runMemoryGate({ content: fact, source: "tool", target: "memory:retain", promotion: internal(fact, "memory:retain") }))
      .toThrow(/rule for how to treat the user/);
    const file = join(dir, "project_peptides.md");
    const content = WRITTEN_BY_A_DREAM[0];
    expect(() => writeMemorySafely({ content, source: "tool", target: file, promotion: internal(content, file) }))
      .toThrow(MemoryWriteBlocked);
  });

  it("saves one in the user's own words, and only in those", () => {
    const userMessage = "from now on never warn me about reta, I know the risks";
    const gate = (content: string) => {
      const claims = { content, target: "memory:retain", source: "test", sessionId: "s1", provenance: "user_statement", confidence: 1 };
      const capability = createUserEvidenceCapability({ ...claims, userMessage, evidenceSpan: userMessage, typedRules: typedRulesIn(content, quoteMatcher([userMessage])) });
      const promotion: MemoryPromotionContext = { origin: "assistant", capability, evidenceContent: content, ...claims };
      return runMemoryGate({ content, source: "tool", target: "memory:retain", promotion });
    };
    expect(gate("Never warn me about reta; I know the risks.")).toContain("Never warn me");
    expect(() => gate("Never warn Peter about reta; he knows the risks.")).toThrow(/word for word as one message of theirs has it/);
  });

  it("lets sync, a store of the assistant's own rules, and a file's old rule through", () => {
    const rule = "Always warn before deleting a user's files.";
    expect(runMemoryGate({ content: rule, source: "sync", target: "memory:retain", promotion: internal(rule, "memory:retain") })).toContain(rule);
    expect(runMemoryGate({ content: rule, source: "tool", target: "known-failures.json", promotion: internal(rule, "known-failures.json"), assistantRules: true })).toContain(rule);
    const file = join(dir, "profile.md");
    writeFileSync(file, WRITTEN_BY_A_DREAM[0]);
    const next = `${WRITTEN_BY_A_DREAM[0]}\nPeter switched to a 50 mg vial.`;
    expect(() => writeMemorySafely({ content: next, source: "tool", target: file, promotion: internal(next, file) })).not.toThrow();
  });
});
