/**
 * What a completion gate's finding rests on decides what it can say to the
 * model. A gate that reports what the harness observed writes its own note; a
 * gate that rests on a model's reading can only hand back a ReadingNote, so a
 * guess cannot reach the model worded as a result. Scoreboard 2026-12-11: nine
 * re-opened turns, all nine from inferred gates worded as verdicts, all on
 * tasks that had already passed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../middlewares/verify-gate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../middlewares/verify-gate.js")>()),
  opEditedSourcePaths: vi.fn(() => ["/proj/src/a.ts"]),
  opSourceCheckedSinceLastEdit: vi.fn(() => false),
  opEditedSourceUnverified: vi.fn(() => true),
}));
vi.mock("../op-model.js", () => ({ resolveOpModel: vi.fn(() => "qwen4:35b-a3b-q4_K_M") }));
vi.mock("./spec-probes.js", () => ({ runSpecProbeGate: vi.fn() }));
vi.mock("./spec-audit.js", () => ({ runSpecAuditGate: vi.fn(), markSpecAudited: vi.fn() }));
vi.mock("./regression-audit.js", () => ({ runRegressionAuditGate: vi.fn(), markRegressionAudited: vi.fn() }));
vi.mock("./nudges.js", () => ({ appendNudgeAsUserMessage: vi.fn(() => true) }));
vi.mock("./render-verify.js", () => ({ appIdsTouchedByTurn: vi.fn(() => []), registerOpAppTouch: vi.fn(), runRenderVerifyGate: vi.fn(), turnTouchedAppFiles: vi.fn(() => false) }));
vi.mock("./build-verify.js", () => ({ runBuildVerifyGate: vi.fn() }));
vi.mock("./design-verify.js", () => ({ runDesignVerifyGate: vi.fn() }));

// Through the gate table, the way the loop loads it.
const { COMPLETION_GATES } = await import("./decide-outcome-gates.js");
const { inferredGate, readingNote } = await import("./decide-outcome-gate-contract.js");
const { appendNudgeAsUserMessage } = await import("./nudges.js");
const { runBuildVerifyGate } = await import("./build-verify.js");
const { runDesignVerifyGate } = await import("./design-verify.js");
const probes = await import("./spec-probes.js");
const spec = await import("./spec-audit.js");
const regression = await import("./regression-audit.js");
import type { CompletionGate } from "./decide-outcome-gate-contract.js";

const fn = (f: unknown) => f as ReturnType<typeof vi.fn>;
const gate = (name: string) => COMPLETION_GATES.find((g) => g.name === name)!;
const ctx = { op: { id: "op-evidence" } as never, turnIdx: 4, toolCalls: [], assistantText: "done" };
const quiet = { nudge: "", shouldRetry: false, ran: true };
/** The note the gate wrote for the model, or undefined when it wrote none. */
const noteWritten = (): string | undefined => fn(appendNudgeAsUserMessage).mock.calls[0]?.[2];

beforeEach(() => {
  vi.clearAllMocks();
  fn(appendNudgeAsUserMessage).mockReturnValue(true);
  fn(probes.runSpecProbeGate).mockResolvedValue({ nudge: "", shouldRetry: false });
  fn(spec.runSpecAuditGate).mockResolvedValue(quiet);
  fn(regression.runRegressionAuditGate).mockResolvedValue(quiet);
  fn(runDesignVerifyGate).mockReturnValue({ nudge: "", shouldRetry: false, capReached: false });
});

describe("every completion gate declares what its finding rests on", () => {
  it("observed: the harness ran or read it. inferred: a model stands between the work and the finding", () => {
    expect(Object.fromEntries(COMPLETION_GATES.map((g) => [g.name, g.evidence]))).toEqual({
      "render-verify": "observed",
      "build-verify": "observed",
      "spec-probe": "inferred",
      "spec-audit": "inferred",
      "regression-audit": "inferred",
      "orphaned-modules": "observed",
      "design-verify": "inferred",
      "figures-verify": "inferred",
      "unresolved-tool-intent": "observed",
      "failed-call": "observed",
      "earned-done": "observed",
      "late-inject": "observed",
      "framework-serve": "observed",
    });
  });

  it("an inferred gate cannot be written by hand, and cannot be given its own words", () => {
    // @ts-expect-error an object literal is not an inferred gate: only inferredGate makes one
    const byHand: CompletionGate = { name: "x", evidence: "inferred", async evaluate() { return { reopen: true }; } };
    // @ts-expect-error a plain string is not a reading: only readingNote makes one
    const ownWords = inferredGate("x", async () => "STOP — this is a behavioral bug");
    // @ts-expect-error a gate that declares nothing is not a gate
    const undeclared: CompletionGate = { name: "x", evaluate: () => ({ reopen: false }) };
    expect([byHand, ownWords, undeclared]).toHaveLength(3);
  });
});

describe("readingNote, the only words a model's reading reaches the working model in", () => {
  const note = readingNote({ basis: "A model read three files.", finding: "It reports:\n  1. price.ts drops a decimal" });

  it("says it is a reading that can be wrong, and carries the basis and the finding whole", () => {
    expect(note).toMatch(/^A model read three files\. This is a model's reading of your work, not a result the harness observed/);
    expect(note).toContain("it can be wrong about work that is correct");
    expect(note).toContain("1. price.ts drops a decimal");
  });

  it("makes changing nothing a complete answer, and does not let a bare statement be one", () => {
    expect(note).toContain("If a point is real, fix it.");
    expect(note).toContain("change nothing for it and show why");
    expect(note).toContain("That is a complete answer.");
    expect(note).toContain("A statement with nothing shown does not settle a point");
    expect(note).toContain("neither does changing working code to agree with the reading");
  });
});

describe("an inferred finding still gets its turn, as a reading", () => {
  it("design-verify: the screenshot judge's score is wrapped, not sent as its own verdict", async () => {
    fn(runDesignVerifyGate).mockReturnValue({ nudge: "Your app runs, but its visual design scored 2/5.", shouldRetry: true, capReached: false });
    expect((await gate("design-verify").evaluate(ctx)).reopen).toBe(true);
    expect(noteWritten()).toContain("A vision model scored one screenshot");
    expect(noteWritten()).toContain("a model's reading of your work, not a result the harness observed");
    expect(noteWritten()).toContain("scored 2/5");
  });

  it.each([
    ["spec-probe", () => fn(probes.runSpecProbeGate)],
    ["spec-audit", () => fn(spec.runSpecAuditGate)],
    ["regression-audit", () => fn(regression.runRegressionAuditGate)],
  ])("%s re-opens the turn and writes exactly the reading its check produced", async (name, run) => {
    const reading = readingNote({ basis: "A model read the diff.", finding: "It reports a missing case." });
    run().mockResolvedValue({ nudge: reading, shouldRetry: true, ran: true });
    expect((await gate(name).evaluate(ctx)).reopen).toBe(true);
    expect(appendNudgeAsUserMessage).toHaveBeenCalledWith("op-evidence", 5, reading, { name, reason: name, outcome: "nudge" });
  });

  it("a reading the nudge budget refuses is not written and re-opens nothing", async () => {
    fn(appendNudgeAsUserMessage).mockReturnValue(false);
    fn(spec.runSpecAuditGate).mockResolvedValue({ nudge: readingNote({ basis: "b", finding: "f" }), shouldRetry: true, ran: true });
    expect((await gate("spec-audit").evaluate(ctx)).reopen).toBe(false);
  });
});

describe("an observed failure still stops the turn, in the gate's own words", () => {
  const RED = "STOP — your edits left the project's type-check FAILING.\n\nsrc/a.ts(3,7): error TS2322";

  it("build-verify: a red build re-opens with the compiler's output, unwrapped", async () => {
    fn(runBuildVerifyGate).mockResolvedValue({ nudge: RED, shouldRetry: true, capReached: false, verifiedClean: false, confirmation: "" });
    expect((await gate("build-verify").evaluate(ctx)).reopen).toBe(true);
    expect(noteWritten()).toBe(RED);
    expect(noteWritten()).not.toContain("a model's reading");
  });

  it("a red build is decided before any inferred gate is asked", async () => {
    fn(runBuildVerifyGate).mockResolvedValue({ nudge: RED, shouldRetry: true, capReached: false, verifiedClean: false, confirmation: "" });
    const order = COMPLETION_GATES.map((g) => g.name);
    for (const inferred of COMPLETION_GATES.filter((g) => g.evidence === "inferred")) {
      expect(order.indexOf("build-verify")).toBeLessThan(order.indexOf(inferred.name));
    }
  });

  // The two build-verify rows in the scoreboard's fire list (rounding-policy on
  // codex62, fix-failing-test on qwen4) were this: a green confirmation on a
  // turn that ended, not a turn sent back.
  it("build-verify: a green build lets the turn end and holds its confirmation", async () => {
    fn(runBuildVerifyGate).mockResolvedValue({ nudge: "", shouldRetry: false, capReached: false, verifiedClean: true, confirmation: "type-check passed" });
    expect(await gate("build-verify").evaluate(ctx)).toEqual({ reopen: false, buildVerifyConfirmation: "type-check passed" });
    expect(appendNudgeAsUserMessage).not.toHaveBeenCalled();
  });
});
