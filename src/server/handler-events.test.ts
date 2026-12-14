import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildExecutionRules } from "./handler-events.js";
import { targetPinForModelOverride } from "../agent-request/target-pin.js";

// The supervisor-side delegation guidance (config/system-prompt.md) promises:
// workers report a result whose first sentence carries the outcome (the
// parent surfaces only a ~180-char preview), and workers never delegate
// further. These tests pin the worker-side execution rules to that contract.
describe("buildExecutionRules", () => {
  const variants = [
    { name: "worktree worker", rules: buildExecutionRules("Linux/macOS. bash runs /bin/bash.", true, new Set(["read", "bash"])) },
    { name: "workspace worker", rules: buildExecutionRules("Linux/macOS. bash runs /bin/bash.", false, new Set(["read", "browser"])) },
  ];

  for (const { name, rules } of variants) {
    it(`${name}: tells the worker to lead its final report with the outcome`, () => {
      expect(rules).toContain("Final report: lead with the concrete outcome");
      expect(rules).toContain("short preview");
    });

    it(`${name}: never instructs sub-delegation (workers cannot spawn workers)`, () => {
      expect(rules).not.toMatch(/agent_spawn|sub-?worker|spawn (an? )?agent|delegate/i);
    });

    it(`${name}: keeps the core loop discipline rules`, () => {
      expect(rules).toContain("EXECUTION RULES:");
      expect(rules).toContain("Platform: Linux/macOS. bash runs /bin/bash.");
      expect(rules).toContain("If a tool fails twice with the same args, switch tools or arguments.");
    });
  }

  // Every line is true of the run that reads it (worker parity audit, 2026-12-13).
  it("promises no tool-call cap: the loop stops a run on progress, never on a count", () => {
    for (const { rules } of variants) {
      expect(rules).not.toMatch(/tool calls max/);
      expect(rules).toContain("There is no limit on tool calls");
    }
  });

  it("gives browser and login rules only to a run that holds the browser", () => {
    const withBrowser = buildExecutionRules("x", false, new Set(["browser"]));
    const without = buildExecutionRules("x", true, new Set(["read", "bash", "edit"]));
    for (const line of ["Browser work:", "Login safety:", "Forms:"]) {
      expect(withBrowser).toContain(line);
      expect(without).not.toContain(line);
    }
  });

  it("never sends a worktree run to python -c instead of read, or to workspace/ instead of its work root", () => {
    expect(variants[0].rules).not.toMatch(/python -c|Save results to workspace/);
    expect(variants[1].rules).toContain("Don't edit repo source.");
  });
});

describe("targetPinForModelOverride", () => {
  it("persists the requested pin rather than a later fallback target", () => {
    const requested = { provider: "anthropic" as const, model: "claude-opus-4-8" };
    const resolvedFallback = { provider: "openai", model: "gpt-4o-mini" };

    expect(targetPinForModelOverride(requested)).toEqual(requested);
    expect(targetPinForModelOverride(requested)).not.toEqual(resolvedFallback);
    expect(targetPinForModelOverride(undefined)).toBeUndefined();
  });
});

// A spawned agent runs until done. The five-minute agentTimeoutMs clock ended
// working agents as surely as stuck ones; a stuck one is found by its progress
// (canonical-loop/work-check-in.ts), which needs the agent's work root on the op.
describe("a spawned agent's budget", () => {
  const src = readFileSync(fileURLToPath(new URL("./handler-events.ts", import.meta.url)), "utf8");

  it("carries no wall clock and hands the loop its work root", () => {
    expect(src).toContain("wallClockMs: 0,");
    expect(src).toContain("wallClockMs: 0, workRoot: worktreeInfo?.path ?? workspace.workRoot ?? undefined,");
    expect(src).not.toContain("config.agentTimeoutMs");
  });
});
