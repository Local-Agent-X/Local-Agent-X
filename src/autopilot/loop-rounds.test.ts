// One shift, round by round: what each kind of round leaves in the event log,
// on the sidebar card and in the next round's context, in which order, and how
// the shift ends.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Operation } from "./operation-types.js";
import type { AutopilotConfig } from "./types.js";

const mocks = vi.hoisted(() => {
  const trace: string[] = [];
  return {
    trace,
    runAutopilotRound: vi.fn(),
    validateRound: vi.fn(),
    commitRound: vi.fn(async (opts: { round: number; agentSummary: string }) => {
      trace.push(`commit ${opts.round} "${opts.agentSummary}"`);
      return "abc1234567";
    }),
    runEndOfShiftBootProof: vi.fn(async () => {
      trace.push("boot-proof");
      return { status: "passed", detail: "ok", durationMs: 1 };
    }),
  };
});

vi.mock("./round-agent.js", () => ({ runAutopilotRound: mocks.runAutopilotRound }));
vi.mock("./validate.js", () => ({
  validateRound: mocks.validateRound,
  partitionByScope: (files: string[]) => ({ inScope: files, outOfScope: [] }),
}));
vi.mock("./commit.js", () => ({ commitRound: mocks.commitRound }));
vi.mock("./boot-proof.js", () => ({ runEndOfShiftBootProof: mocks.runEndOfShiftBootProof }));
vi.mock("./lock.js", () => ({ releaseLock: () => { mocks.trace.push("release-lock"); } }));
vi.mock("./sidebar-broadcast.js", () => ({
  broadcastStarted: async () => { mocks.trace.push("card started"); },
  broadcastProgress: async (_id: string, line: string) => { mocks.trace.push(`card ${line}`); },
  broadcastCompleted: async (_id: string, line: string, ok: boolean) => { mocks.trace.push(`card done ${ok}: ${line}`); },
}));

const { runAutopilotLoop, requestStop, isStopRequested, getActiveAutopilotOp } = await import("./loop.js");
const { setSetting } = await import("../settings.js");

let workspaceDir: string;

beforeAll(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "autopilot-rounds-"));
  setSetting("developer_mode", true);
});
afterAll(() => {
  setSetting("developer_mode", false);
  rmSync(workspaceDir, { recursive: true, force: true });
});
beforeEach(() => {
  mocks.trace.length = 0;
  mocks.runAutopilotRound.mockReset();
  mocks.validateRound.mockReset();
  mocks.commitRound.mockClear();
  mocks.runEndOfShiftBootProof.mockClear();
});

function agentSays(output: string, doneReason: string | null = null) {
  return async (_deps: unknown, opts: { round: number }) => {
    mocks.trace.push(`agent ${opts.round}`);
    return { output, autopilotDone: doneReason !== null, doneReason, stopReason: "end_turn", selfEditCallsThisRound: 1, durationMs: 1 };
  };
}

function verdict(outcome: string, filesChanged: string[] = [], detail = "") {
  return async () => {
    mocks.trace.push(`validate ${outcome}`);
    return { outcome, filesChanged, detail, oversizedFiles: [] };
  };
}

function newRun(overrides: Partial<AutopilotConfig> = {}): { op: Operation; run: () => Promise<void> } {
  const id = `op_ap_rounds_${Math.random().toString(36).slice(2, 8)}`;
  mkdirSync(join(workspaceDir, id), { recursive: true });
  const autopilot: AutopilotConfig = {
    topic: "fix cron edge cases", scope: ["src/cron/"], durationMs: 600_000, maxRounds: 10, maxNoopRounds: 2,
    maxSelfEditCalls: 5, withTests: false, worktreePath: "/tmp/wt", worktreeName: "autopilot-test",
    branchName: "autopilot/test/1", baseBranch: "main", buildCommand: "npm run build", buildTimeoutMs: 60_000,
    testCommand: "npm test", testTimeoutMs: 60_000, fileSizeLimit: 400, ...overrides,
  };
  const op: Operation = {
    id, goal: autopilot.topic, summary: "", phases: [], status: "running", createdAt: Date.now(),
    currentPhase: 0, sharedState: {}, events: [], autopilot, autopilotRounds: [],
  };
  const deps = { config: {} as never, apiKey: "k", model: "m", provider: "anthropic" as const, allTools: [], workspaceDir };
  return { op, run: () => runAutopilotLoop(op, deps) };
}

describe("an autopilot shift, round by round", () => {
  it("records every kind of round in order and carries each into the next", async () => {
    mocks.runAutopilotRound
      .mockImplementationOnce(agentSays("fixed the parser"))
      .mockImplementationOnce(agentSays("looked around"))
      .mockImplementationOnce(async () => { throw new Error("socket closed"); })
      .mockImplementationOnce(agentSays("broke it"))
      .mockImplementationOnce(agentSays("AUTOPILOT_DONE: all covered\nlast touch", "all covered"));
    mocks.validateRound
      .mockImplementationOnce(verdict("passed", ["src/cron/a.ts"]))
      .mockImplementationOnce(verdict("noop"))
      .mockImplementationOnce(verdict("failed-build", ["src/cron/b.ts"], "TS2322"))
      .mockImplementationOnce(verdict("passed", ["src/cron/c.ts", "src/cron/d.ts"]));
    const { op, run } = newRun();
    await run();

    expect(mocks.trace).toEqual([
      "card started",
      "card ▶ Round 1 starting (10 min budget left)", "agent 1", "validate passed", 'commit 1 "fixed the parser"',
      "card ✓ Round 1 passed — 1 file, commit abc12345",
      "card ▶ Round 2 starting (10 min budget left)", "agent 2", "validate noop", "card ⏭ Round 2 no-op (1/2)",
      "card ▶ Round 3 starting (10 min budget left)",
      "card ▶ Round 4 starting (10 min budget left)", "agent 4", "validate failed-build", "card ✗ Round 4 failed-build: TS2322",
      "card ▶ Round 5 starting (10 min budget left)", "agent 5", "validate passed", 'commit 5 "last touch"',
      "card 🔌 Boot proof: launching server + smoke check…", "boot-proof",
      "card done true: completed — 5 rounds, 2 passed, 4 self_edit calls",
      "release-lock",
    ]);
    expect(op.events.slice(0, -1).map((e) => `${e.level}: ${e.message}`)).toEqual([
      "progress: Round 1 starting (10 min left)", "progress: Round 1 passed (abc12345, 1 files)",
      "progress: Round 2 starting (10 min left)", "info: Round 2 no-op (1/2)",
      "progress: Round 3 starting (10 min left)",
      "progress: Round 4 starting (10 min left)", "error: Round 4 failed-build: TS2322",
      "progress: Round 5 starting (10 min left)",
      "info: Boot proof passed: ok",
    ]);
    expect(op.events.at(-1)?.level).toBe("done");
    expect(op.autopilotRounds?.map((r) => [r.round, r.outcome, r.summary, r.filesInScope.length, r.commitSha])).toEqual([
      [1, "passed", "fixed the parser", 1, "abc1234567"],
      [2, "noop", "looked around", 0, null],
      [3, "agent-error", "Agent crashed: socket closed", 0, null],
      [4, "failed-build", "broke it", 1, null],
      [5, "passed", "all covered", 2, "abc1234567"],
    ]);
    expect(mocks.runAutopilotRound.mock.calls.map(([, o]) => [o.round, o.roundsCompleted, o.selfEditUsed, o.lastRound])).toEqual([
      [1, 0, 0, undefined],
      [2, 1, 1, { outcome: "passed", summary: "fixed the parser", buildError: undefined }],
      [3, 2, 2, { outcome: "noop", summary: "looked around", buildError: undefined }],
      [4, 3, 2, { outcome: "agent-error", summary: "Agent crashed: socket closed" }],
      [5, 4, 3, { outcome: "failed-build", summary: "broke it", buildError: "TS2322" }],
    ]);

    expect(op.status).toBe("completed");
    const summary = JSON.parse(readFileSync(join(workspaceDir, op.id, "summary.json"), "utf-8"));
    expect(summary).toMatchObject({ state: "completed", totalRounds: 5, selfEditCalls: 4, bootProof: { status: "passed" } });
    expect(existsSync(join(workspaceDir, op.id, "summary.md"))).toBe(true);
    expect(getActiveAutopilotOp(op.id)).toBeNull();
  });

  it("only a passed round clears the no-op count, and the shift ends when it reaches the limit", async () => {
    mocks.runAutopilotRound.mockImplementation(agentSays("nothing"));
    mocks.validateRound
      .mockImplementationOnce(verdict("noop"))
      .mockImplementationOnce(verdict("passed", ["a.ts"]))
      .mockImplementationOnce(verdict("noop"))
      .mockImplementationOnce(verdict("failed-test", ["a.ts"], "1 failed"))
      .mockImplementationOnce(verdict("noop"));
    const { op, run } = newRun({ buildCommand: null });
    await run();

    expect(op.autopilotRounds).toHaveLength(5);
    expect(mocks.trace.at(-2)).toBe("card done true: no-progress — 5 rounds, 1 passed, 5 self_edit calls");
    expect(mocks.runEndOfShiftBootProof).not.toHaveBeenCalled();
  });

  it("ends at the round cap and at the time budget", async () => {
    mocks.runAutopilotRound.mockImplementation(agentSays("more"));
    mocks.validateRound.mockImplementation(verdict("failed-size", ["a.ts"], "too big"));
    await newRun({ maxRounds: 2 }).run();
    expect(mocks.trace.at(-2)).toBe("card done true: max-rounds — 2 rounds, 0 passed, 2 self_edit calls");

    await newRun({ durationMs: 0 }).run();
    expect(mocks.trace.at(-2)).toBe("card done true: deadline — 0 rounds, 0 passed");
  });

  it("a stop request lets the round finish, then ends the shift as cancelled and is cleared", async () => {
    const { op, run } = newRun();
    mocks.runAutopilotRound.mockImplementation(async (deps: unknown, opts: { round: number }) => {
      requestStop(op.id);
      return agentSays("done some")(deps, opts);
    });
    mocks.validateRound.mockImplementation(verdict("passed", ["a.ts"]));
    await run();

    expect(mocks.commitRound).toHaveBeenCalledTimes(1);
    expect(op.status).toBe("cancelled");
    expect(mocks.runEndOfShiftBootProof).not.toHaveBeenCalled();
    expect(isStopRequested(op.id)).toBe(false);
  });

  it("a throw outside the agent fails the shift and keeps the self_edit count", async () => {
    mocks.runAutopilotRound.mockImplementation(agentSays("x"));
    mocks.validateRound.mockRejectedValue(new Error("git gone"));
    const { op, run } = newRun();
    await run();

    expect(op.status).toBe("failed");
    expect(op.events.some((e) => e.level === "error" && e.message === "Loop crashed: git gone")).toBe(true);
    expect(mocks.trace.slice(-2)).toEqual(["card done false: error — 0 rounds, 0 passed, 1 self_edit calls", "release-lock"]);
  });
});
