import { describe, it, expect } from "vitest";
import { loadSystemPrompt } from "./config-loader.js";
import { buildExecutionRules } from "./server/handler-events.js";

// Prompt contract — pins the supervisor-side Delegation / Background-operations
// guidance in config/system-prompt.md so future prompt edits can't silently
// regress the delegation-craft campaign (8efea831, bf027eea, e296eb375).
// Loaded via the REAL loader, not a hardcoded copy: this asserts what the
// running server actually ships as its system prompt.

const prompt = loadSystemPrompt();

/** The "## Delegation" section body, up to the next H2 heading. */
function delegationSection(): string {
  const match = prompt.match(/^## Delegation$([\s\S]*?)(?=^## )/m);
  expect(match, "system prompt must contain a '## Delegation' H2 section").toBeTruthy();
  return match![1];
}

/** The "## Background operations" section body, up to the next H2 heading. */
function backgroundOpsSection(): string {
  const match = prompt.match(/^## Background operations$([\s\S]*?)(?=^## )/m);
  expect(match, "system prompt must contain a '## Background operations' H2 section").toBeTruthy();
  return match![1];
}

describe("supervisor prompt contract — Delegation section", () => {
  // A judgment, not a mandate: frontier models delegate on their own, and a
  // rule that forces it costs more than it buys (Anthropic's harness guidance).
  it("weighs a busy chat against the brief: delegate when it pays", () => {
    const section = delegationSection();
    expect(section).toContain("Delegate when it pays");
    expect(section).toContain("A user waiting minutes on a busy chat is the cost to weigh against the brief");
  });

  it("requires self-contained briefs because workers cannot see the conversation", () => {
    const section = delegationSection();
    expect(section).toContain("Workers cannot see this conversation");
    expect(section).toContain("Every brief must be self-contained");
  });

  it("names the banned lazy brief phrases verbatim", () => {
    const section = delegationSection();
    expect(section).toContain('"Based on your findings"');
    expect(section).toContain('"fix the bug we discussed"');
    expect(section).toContain('"continue the work"');
    expect(section).toContain("guaranteed failures");
  });

  it("scopes steering (agent_redirect / agent_message) to running workers", () => {
    // The handler refuses words put to a finished run
    // (agency/handler-finished-run-words.test.ts), so the prompt only routes.
    const section = delegationSection();
    expect(section).toMatch(/still running[^\n]*`agent_redirect` \/ `agent_message`[^\n]*A finished run refuses both/);
  });

  it("mandates spawning fresh after a worker reports (terminal runs never continue)", () => {
    const section = delegationSection();
    expect(section).toContain("Worker has reported and follow-on work remains");
    expect(section).toContain("spawn a fresh worker");
    expect(section).toContain('Never write "continue where the last worker left off"');
  });
});

describe("supervisor prompt contract — removed tools stay removed", () => {
  it("never mentions agent_pause or agent_resume", () => {
    expect(prompt).not.toMatch(/agent_pause/);
    expect(prompt).not.toMatch(/agent_resume/);
  });

  it("never mentions the removed operation_start tool", () => {
    expect(prompt).not.toMatch(/operation_start/);
  });
});

describe("supervisor prompt contract — Background operations section", () => {
  it("names the always-available op supervisor trio", () => {
    const section = backgroundOpsSection();
    expect(section).toContain("`op_status`");
    expect(section).toContain("`op_kill`");
    expect(section).toContain("`op_redirect`");
  });

  it("describes op_submit_async as loading via tool search, not eager", () => {
    const section = backgroundOpsSection();
    expect(section).toMatch(/`op_submit_async`[\s\S]*?load via tool search/);
  });
});

describe("cross-seam contract — supervisor expectations match worker rules", () => {
  it("supervisor reads BACKGROUND COMPLETIONS previews AND workers are told to lead with the outcome", () => {
    // Supervisor half: results surface as a BACKGROUND COMPLETIONS block whose
    // entries carry only short result previews.
    const results = delegationSection();
    expect(results).toContain("BACKGROUND COMPLETIONS");
    expect(results).toContain("result previews");
    expect(backgroundOpsSection()).toContain("BACKGROUND COMPLETIONS");

    // Worker half: buildExecutionRules instructs the outcome-first final
    // report in BOTH worker variants, so the preview the supervisor surfaces
    // actually contains the result.
    for (const requiresWorktree of [true, false]) {
      const rules = buildExecutionRules("Linux/macOS. bash runs /bin/bash.", requiresWorktree, new Set(["read", "bash"]));
      expect(rules).toContain("Final report: lead with the concrete outcome");
      expect(rules).toContain("short preview");
    }
  });
});

describe("prompt contract — a missing fact is searched for before the user is asked", () => {
  it("sends the agent to the user's mail for a person's address before it says it doesn't have one", () => {
    // "Email Tyler" got "I don't have his email" after memory alone came back
    // empty; his messages in the inbox carried it (2026-11-11).
    const rule = prompt.match(/\*\*Recall failure ≠ absence\.\*\*[^\n]*/)?.[0] ?? "";
    expect(rule).toContain("`email_search`");
    expect(rule).toContain("before asking the user for an address");
  });
});

describe("prompt contract — the agent decides when its change needs a second read", () => {
  // A deploy config's security policy was called verified on a build that
  // never reads that file, and committed (2026-12-22). The owner wants the
  // review asked for by the agent when the change calls for it, as a judgment:
  // no step on every change, and no button for the user to press. The whole
  // rule is on the tool that starts the reviewer (agents/tools.test.ts); the
  // prompt carries the one clause its budget has room for.
  it("the verification rule sends a change the check never ran to a review worker before the commit", () => {
    const rule = prompt.match(/\*\*Verify at the level of the ask\.\*\*[^\n]*/)?.[0] ?? "";
    expect(rule).toContain("Your check never ran the change (a deploy config, a migration) → a `review` worker reads it before you commit.");
  });
});
