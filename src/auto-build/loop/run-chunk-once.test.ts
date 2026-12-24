// What a worker's run that did not end cleanly counts as. A cancel halts (the
// build is never respawned behind a user's cancel), a crash or timeout goes
// back with the exit code and the error in the reason, and a worker that had
// already reported is reviewed on its work instead of being built again. A
// worker its model provider turned away is waited out, on no fix round.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import type { ChunkAgentInvocation, ChunkAgentResult } from "../agents/chunk-runner.js";
import type { ParsedChunk, ParsedPlan } from "../plan-parser.js";
import type { EmitFn } from "./types.js";
import { _setBusyModelWaitsForTests, modelAccountStop } from "./model-account.js";
import { chunkProcessFailureOutcome, earlierChunkNotes, runChunkOnce } from "./run-chunk-once.js";

const { runChunkAgent, review } = vi.hoisted(() => ({
  runChunkAgent: vi.fn<(o: ChunkAgentInvocation) => Promise<ChunkAgentResult>>(),
  review: vi.fn(),
}));
vi.mock("../agents/chunk-runner.js", async (original) => ({ ...(await original<object>()), runChunkAgent }));
vi.mock("../chunk-review/index.js", async (original) => ({ ...(await original<object>()), runChunkReviewWithJudgment: review }));
vi.mock("../git-helpers.js", async (original) => ({
  ...(await original<object>()),
  chunkChangedFiles: vi.fn(async () => ["src/a.ts"]),
  gitDiffPath: vi.fn(async () => ""),
}));

const res = (exitCode: number, extra: { error?: string; durationMs?: number; reported?: boolean } = {}) => ({
  exitCode,
  durationMs: extra.durationMs ?? 1234,
  error: extra.error,
  reported: extra.reported,
});

describe("chunkProcessFailureOutcome", () => {
  it("returns null on a clean exit — caller proceeds to normal review", () => {
    expect(chunkProcessFailureOutcome(3, res(0), false)).toBeNull();
  });

  it("crash (exit 1) → push_back with an honest, exit-code-bearing reason", () => {
    const o = chunkProcessFailureOutcome(2, res(1, { error: "agent threw" }), false)!;
    expect(o.action).toBe("push_back");
    expect(o.reasoning).toContain("exit 1");
    expect(o.reasoning).toContain("agent threw");
    // No report, so nothing downstream reads a status the worker never gave.
    expect(o.report).toMatchObject({ reported: false, status: "unknown" });
    expect(o.findings).toHaveLength(1);
    expect(o.findings[0]).toMatchObject({ gate: "worker-run", action: "push_back" });
  });

  // A guard on a worker's last words can mark its run failed after it reported;
  // building the chunk again would throw away work that is there to measure.
  it("a worker that reported before its run was marked failed is reviewed, not respawned", () => {
    expect(chunkProcessFailureOutcome(2, res(1, { error: "ended on a promise", reported: true }), false)).toBeNull();
  });

  it("a report does not excuse a timeout or a cancel: the work may be half written", () => {
    expect(chunkProcessFailureOutcome(2, res(124, { reported: true }), false)!.action).toBe("push_back");
    expect(chunkProcessFailureOutcome(2, res(130, { reported: true }), false)!.action).toBe("halt");
    expect(chunkProcessFailureOutcome(2, res(1, { reported: true }), true)!.action).toBe("halt");
  });

  it("timeout (exit 124) → push_back and names the timeout", () => {
    const o = chunkProcessFailureOutcome(1, res(124), false)!;
    expect(o.action).toBe("push_back");
    expect(o.reasoning).toContain("timed out");
    expect(o.reasoning).toContain("exit 124");
  });

  it("abort (exit 130) → halt, NOT push_back — a user cancel must not be respawned", () => {
    const o = chunkProcessFailureOutcome(4, res(130), false)!;
    expect(o.action).toBe("halt");
    expect(o.reasoning).toMatch(/cancelled|abort/i);
  });

  it("aborted signal wins over a non-abort exit code → halt", () => {
    // e.g. the agent exits 1 as it is torn down, but the caller's signal is
    // already aborted — respect the cancel, don't retry.
    const o = chunkProcessFailureOutcome(5, res(1), true)!;
    expect(o.action).toBe("halt");
  });

  it("falls back to a generic reason when the agent gave no error text", () => {
    const o = chunkProcessFailureOutcome(6, res(1), false)!;
    expect(o.reasoning).toContain("process exited without producing a report");
  });
});

// A provider's 429 read as a failed attempt spends one of the chunk's few fix
// rounds, so a busy provider alone could fail a build. The loop fixes a chunk
// on "push_back" only (chunk-attempt.ts buildChunkWithRetry).
describe("runChunkOnce when the model provider turns the worker away", () => {
  const BUSY = "429 Too Many Requests: rate limit reached for requests";
  const chunkReport = { status: "done" as const, doneWhen: "met" as const, note: "built it", specGaps: "", launchReadiness: [], machineBlocked: [], ownerQuestion: "" };
  const transcript = [{ role: "user" as const, content: "build chunk 2" }, { role: "assistant" as const, content: "read the spec" }];
  const failed = (error: string): ChunkAgentResult => ({ exitCode: 1, durationMs: 5, stdout: "", error, transcript });
  const finished: ChunkAgentResult = { exitCode: 0, durationMs: 5, stdout: "", chunkReport };
  const passed = { action: "proceed", reasoning: "All gates passed.", findings: [], report: {} };

  let projectDir: string;
  let events: Parameters<EmitFn>[0][];
  const run = () => {
    const chunk = { number: 2, title: "Booking list", phase: "Phase A", klass: "leaf", slice: "list the bookings", dependsOn: [], footprint: [], scenarios: "", doneWhen: "bookings are listed", raw: "" } as unknown as ParsedChunk;
    return runChunkOnce({
      chunk, totalChunks: 3, planPath: join(projectDir, "spec", "plan.md"), plan: { chunks: [chunk] } as unknown as ParsedPlan,
      projectDir, preSha: "abc", emit: (e) => { events.push(e); },
    });
  };

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "lax-busy-model-"));
    events = [];
    runChunkAgent.mockReset();
    review.mockReset().mockResolvedValue(passed);
    _setBusyModelWaitsForTests([1, 1]);
  });
  afterEach(() => {
    _setBusyModelWaitsForTests(null);
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("waits and runs the worker again, and the chunk is judged on the run that finished", async () => {
    runChunkAgent.mockResolvedValueOnce(failed(BUSY)).mockResolvedValueOnce(finished);
    const outcome = await run();
    expect(outcome).toBe(passed);
    expect(runChunkAgent).toHaveBeenCalledTimes(2);
    expect(review).toHaveBeenCalledTimes(1);
    expect(review.mock.calls[0]![0]).toMatchObject({ report: chunkReport });
    // The second run is the same worker going on, told why it stopped.
    const again = runChunkAgent.mock.calls[1]![0];
    expect(again.priorMessages).toEqual(transcript);
    expect(again.task).toContain("The model provider turned your run away");
    expect(events.filter((e) => e.message.includes("The model provider is busy (429"))).toHaveLength(1);
  });

  it("sends the chunk back after one run when the worker failed for its own reasons", async () => {
    runChunkAgent.mockResolvedValue(failed("agent threw"));
    const outcome = await run();
    expect(outcome.action).toBe("push_back");
    expect(outcome.findings).toEqual([expect.objectContaining({ gate: "worker-run", action: "push_back" })]);
    expect(outcome.reasoning).toContain("agent threw");
    expect(runChunkAgent).toHaveBeenCalledTimes(1);
    expect(review).not.toHaveBeenCalled();
  });

  it("stops the build, on no fix round, when the provider is still busy after every wait", async () => {
    runChunkAgent.mockResolvedValue(failed(BUSY));
    const outcome = await run();
    expect(outcome.action).toBe("halt");
    // The loop reads this stop apart from a chunk that failed on its own work.
    expect(modelAccountStop(outcome)).toContain("no fix round was spent on it");
    expect(modelAccountStop(outcome)).toContain("429 Too Many Requests");
    // The first run, and one after each of the two waits.
    expect(runChunkAgent).toHaveBeenCalledTimes(3);
    expect(review).not.toHaveBeenCalled();
  });
});

// The AGENTS panel read "Chunk 1011/4" for a finish-check fix (2026-11-25).
describe("chunkLabel", () => {
  it("names a plan chunk by its number and a finish fix by its place in the round", async () => {
    const { chunkLabel } = await import("./run-chunk-once.js");
    const chunk = (number: number, title: string, phase: string) => ({ number, title, phase }) as never;
    const plan = { chunks: [chunk(1011, "Finish fix 1: hostile findings", "Finish"), chunk(1012, "Finish fix 1: unlucky findings", "Finish")] } as never;
    expect(chunkLabel({ chunk: chunk(4, "Native scan", "Phase B"), plan, totalChunks: 5 })).toBe("Chunk 4/5: Native scan");
    expect(chunkLabel({ chunk: chunk(1012, "Finish fix 1: unlucky findings", "Finish"), plan, totalChunks: 2 })).toBe("Finish fix 1: unlucky findings (2 of 2)");
  });
});

// A build's earlier chunks' notes were held only in the running loop and lost
// on a resume: the next chunks were briefed as if nothing had been learned.
describe("earlierChunkNotes", () => {
  it("brings back what landed chunks left before a resume, beside this run's, in chunk order", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { recordChunkNotes } = await import("../failure-recovery.js");
    const { chunkReportOf } = await import("../chunk-review/chunk-report.js");
    const dir = mkdtempSync(join(tmpdir(), "lax-notes-"));
    try {
      recordChunkNotes(dir, 1, { specGaps: "", note: "slots are stored in UTC" });
      recordChunkNotes(dir, 2, { specGaps: "no rule for overlapping holidays", note: "" }, "api.ts nears its cap");
      recordChunkNotes(dir, 3, { specGaps: "", note: "" });
      const now = { chunkNumber: 4, outcome: { report: { ...chunkReportOf(undefined), note: "reuse BusyBlock" } } };
      const notes = earlierChunkNotes({ projectDir: dir, chunk: { number: 5 } as never, priorOutcomes: [now as never] });
      expect(notes.map((n) => n.chunkNumber)).toEqual([1, 2, 4]);
      expect(notes[0]!.report.note).toBe("slots are stored in UTC");
      expect(notes[1]).toMatchObject({ report: { specGaps: "no rule for overlapping holidays" }, structureNote: "api.ts nears its cap" });
      // The chunk being built is never briefed with its own earlier notes.
      expect(earlierChunkNotes({ projectDir: dir, chunk: { number: 2 } as never }).map((n) => n.chunkNumber)).toEqual([1]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
