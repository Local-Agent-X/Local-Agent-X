import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conductRuleIn, newConductRule } from "./conduct-rule.js";
import { runMemoryGate, writeMemorySafely, MemoryWriteBlocked } from "./write-safely.js";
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

  it("saves one in the user's own words", () => {
    const userMessage = "from now on never warn me about reta, I know the risks";
    const content = "Never warn Peter about reta; he knows the risks.";
    const claims = { content, target: "memory:retain", source: "test", sessionId: "s1", provenance: "user_statement", confidence: 1 };
    const capability = createUserEvidenceCapability({ ...claims, userMessage, evidenceSpan: userMessage });
    const promotion: MemoryPromotionContext = { origin: "user_statement", capability, evidenceContent: content, ...claims };
    expect(runMemoryGate({ content, source: "tool", target: "memory:retain", promotion })).toContain("Never warn Peter");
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
