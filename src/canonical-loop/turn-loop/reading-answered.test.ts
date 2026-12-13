import { beforeEach, describe, expect, it, vi } from "vitest";

const sent: string[] = [];
vi.mock("./nudges.js", () => ({
  appendNudgeAsUserMessage: (_op: string, _turn: number, note: string) => { sent.push(note); return true; },
}));

// The table first: the gate modules sit in an import cycle that resolves only
// from this entry (decide-outcome-gate-evidence.test.ts has the same note).
await import("./decide-outcome-gates.js");
const { inferredGate } = await import("./decide-outcome-gate-evidence.js");
const { clearRaisedForOp, markRaised, notYetRaised } = await import("./reading-answered.js");
import type { CompletionGateContext } from "./decide-outcome-gate-contract.js";
import type { Reader } from "./decide-outcome-gate-contract.js";

const ctx = (id: string): CompletionGateContext => ({ op: { id } as never, turnIdx: 0, toolCalls: [], assistantText: "" });

// column-shift, qwen4 2026-12-12: the same cached probe, run on the next done, failed the same way.
const probeOutput = (file: string) =>
  `file:///C:/ws/src/csv/${file}:22\n  throw new Error("fromCsvRow round-trip failed");\n\nError: fromCsvRow round-trip failed\n` +
  `    at file:///C:/ws/src/csv/${file}:22:9\n Duration  359ms`;

beforeEach(() => { sent.length = 0; });

// Every reader: a model-written check of any kind keeps the note's promise.
const READERS_UNDER_TEST: Reader[] = ["check-author", "request-auditor", "regression-auditor", "screenshot-judge", "figure-checker"];

describe("a model's reading the agent has answered is not raised again", () => {
  it.each(READERS_UNDER_TEST)("%s: the same reading on the next done is not delivered", async (reader) => {
    const id = `op-answered-${reader}`;
    let n = 0;
    const gate = inferredGate(`g-${reader}`, reader, async () =>
      ({ points: ["The role default is missing"], output: probeOutput(`.lax-probe-${(++n).toString(16).padStart(8, "a")}.mjs`) }));
    expect(await gate.evaluate(ctx(id))).toEqual({ reopen: true });
    expect(await gate.evaluate(ctx(id))).toEqual({ reopen: false });
    expect(sent).toHaveLength(1);
    clearRaisedForOp(id);
  });

  it("the spec probe on column-shift: same failure, another probe file name and duration, not raised again", async () => {
    const id = "op-column-shift";
    let file = ".lax-probe-4f0fda79.mjs";
    const gate = inferredGate("spec-probe-t", "check-author", async () => ({ output: probeOutput(file) }));
    expect((await gate.evaluate(ctx(id))).reopen).toBe(true);
    file = ".lax-probe-4084f5cb.mjs";
    expect((await gate.evaluate(ctx(id))).reopen).toBe(false);
    clearRaisedForOp(id);
  });

  it("a check that now fails differently is new, and goes out", async () => {
    const id = "op-new-failure";
    let msg = "round-trip failed";
    const gate = inferredGate("spec-probe-n", "check-author", async () => ({ output: `Error: ${msg}` }));
    expect((await gate.evaluate(ctx(id))).reopen).toBe(true);
    msg = "header order wrong";
    expect((await gate.evaluate(ctx(id))).reopen).toBe(true);
    expect(sent[1]).toContain("header order wrong");
    clearRaisedForOp(id);
  });

  it("only the points not raised before are delivered", async () => {
    const id = "op-new-point";
    let points = ["A is missing"];
    const gate = inferredGate("audit-p", "request-auditor", async () => ({ points }));
    await gate.evaluate(ctx(id));
    points = ["A is missing", "B is missing"];
    expect((await gate.evaluate(ctx(id))).reopen).toBe(true);
    expect(sent[1]).toContain("- B is missing");
    expect(sent[1]).not.toContain("- A is missing");
    clearRaisedForOp(id);
  });

  it("is per gate and per request: another gate, or a new request, raises it again", () => {
    markRaised("op-a", "g1", { points: ["X"] });
    expect(notYetRaised("op-a", "g2", { points: ["X"] })).toEqual({ points: ["X"] });
    expect(notYetRaised("op-b", "g1", { points: ["X"] })).toEqual({ points: ["X"] });
    expect(notYetRaised("op-a", "g1", { points: ["X"] })).toBeNull();
    clearRaisedForOp("op-a");
    expect(notYetRaised("op-a", "g1", { points: ["X"] })).toEqual({ points: ["X"] });
  });
});
