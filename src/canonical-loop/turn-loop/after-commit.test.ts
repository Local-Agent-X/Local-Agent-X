import { describe, it, expect, vi, beforeEach } from "vitest";

// guard-fire.ts records banked fires through the real emitter, which appends
// to the op's on-disk event log.
vi.mock("../event-emitter.js", () => ({ emit: vi.fn(), emitErrorOnce: vi.fn(), publishStreamChunk: vi.fn() }));

import { runAfterCommit, type CommittedTurn } from "./after-commit.js";
import { emit } from "../event-emitter.js";
import { TROUBLE_TO_OTHERS } from "../public/others-words.js";
import type { Op } from "../../ops/types.js";
import type { CanonicalEvent, OpTurnRow } from "../types.js";
import { insertOpTurn } from "../store.js";
import { INTERRUPTED_WORK_NOTE, interruptedWorkNote, noteMessageRead } from "./interrupted-work.js";

const op = { id: "op-after-commit" } as unknown as Op;

/** A stored step with one change landed (HOME is a throwaway, test/setup/test-env.ts). */
function step(opId: string, turnIdx: number, tool: string): void {
  const row: OpTurnRow = {
    opId,
    turnIdx,
    providerState: { adapterName: "test", adapterVersion: "1", providerPayload: {} },
    toolCallSummary: [{ tool, argsHash: "h", resultStatus: "ok", durationMs: 1, committing: true }],
    terminalReason: null,
    redirectConsumed: false,
    createdAt: new Date().toISOString(),
  };
  insertOpTurn(row);
}

function makeDeps() {
  return {
    requestSkillReviewForOp: vi.fn(),
    snapshotTouchedApps: vi.fn(async () => {}),
    appendNudgeAsUserMessage: vi.fn(() => true),
    recoverCommittedStrategyPivot: vi.fn(() => false),
    emitErrorOnce: vi.fn(() => ({ seq: 1 }) as unknown as CanonicalEvent),
  };
}

function turn(over: Partial<CommittedTurn> = {}): CommittedTurn {
  return { op, turnIdx: 5, learningSessionId: null, toolCalls: [], earnedFires: [], directive: null, ...over };
}

beforeEach(() => vi.clearAllMocks());

describe("runAfterCommit", () => {
  it("runs review, snapshot, earned fires and directive in that order", () => {
    const deps = makeDeps();
    const toolCalls = [{ toolCallId: "c1", tool: "write_file", args: {} }];
    runAfterCommit(turn({
      learningSessionId: "s1",
      toolCalls,
      earnedFires: [{ name: "build-verify", reason: "verified-clean", outcome: "honest-terminal" }],
      directive: { kind: "nudge", next: "carry-on", reason: "r", firedBy: "open-steps", message: "next" },
    }), deps);

    expect(deps.requestSkillReviewForOp).toHaveBeenCalledWith(op, "s1", 5);
    expect(deps.snapshotTouchedApps).toHaveBeenCalledWith(toolCalls, 5);
    expect(emit).toHaveBeenCalledWith(op.id, "middleware_fired", { name: "build-verify", reason: "verified-clean", outcome: "honest-terminal", turnIdx: 5 });
    expect(deps.appendNudgeAsUserMessage).toHaveBeenCalledWith(op.id, 6, "next", { name: "open-steps", reason: "r", outcome: "nudge", next: "carry-on" }, undefined);

    const order = [
      deps.requestSkillReviewForOp.mock.invocationCallOrder[0],
      deps.snapshotTouchedApps.mock.invocationCallOrder[0],
      vi.mocked(emit).mock.invocationCallOrder[0],
      deps.appendNudgeAsUserMessage.mock.invocationCallOrder[0],
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  // interrupted-work.ts reads this to tell a message that follows a finished
  // reply from one that interrupts work: only the first leaves the run be.
  describe("records whether the model ended its reply on the step", () => {
    const EDIT = [{ toolCallId: "c1", tool: "edit", args: {} }];
    /** Step 0 changed a file, step 1 is `over`, and a message is read on step 2. */
    function noteAfter(label: string, over: Partial<CommittedTurn>): string | null {
      const interrupted = { id: `op-after-commit-${label}` } as unknown as Op;
      step(interrupted.id, 0, "edit");
      runAfterCommit(turn({ op: interrupted, turnIdx: 1, ...over }), makeDeps());
      noteMessageRead(interrupted.id, 2);
      return interruptedWorkNote(interrupted, [], () => false);
    }

    it("a reply with no tool call ended, whatever kept the run open after it", () => {
      expect(noteAfter("text-only", { toolCalls: [] })).toBeNull();
    });

    it("a reply that called a tool and said done, kept open only for a waiting message, ended", () => {
      expect(noteAfter("reopened", { toolCalls: EDIT, earnedFires: [{ name: "late-inject", reason: "late-inject", outcome: "reopen" }] })).toBeNull();
    });

    it("a reply that called a tool was still working", () => {
      expect(noteAfter("working", { toolCalls: EDIT })).toBe(INTERRUPTED_WORK_NOTE);
      expect(noteAfter("working-fired", { toolCalls: EDIT, earnedFires: [{ name: "build-verify", reason: "verified-clean", outcome: "honest-terminal" }] })).toBe(INTERRUPTED_WORK_NOTE);
    });
  });

  it("asks for no skill review without a terminal outcome's learning session", () => {
    const deps = makeDeps();
    runAfterCommit(turn(), deps);
    expect(deps.requestSkillReviewForOp).not.toHaveBeenCalled();
    expect(deps.snapshotTouchedApps).toHaveBeenCalledTimes(1);
  });

  it("applies an abort through the injected emitErrorOnce, and nothing without a directive", () => {
    const deps = makeDeps();
    runAfterCommit(turn(), deps);
    expect(deps.emitErrorOnce).not.toHaveBeenCalled();
    expect(deps.appendNudgeAsUserMessage).not.toHaveBeenCalled();

    runAfterCommit(turn({ directive: { kind: "abort", reason: "r", firedBy: "loop-detection", message: "stop" } }), deps);
    expect(deps.emitErrorOnce).toHaveBeenCalledWith(op.id, { code: "middleware-abort", message: "stop", retryable: false, othersMessage: TROUBLE_TO_OTHERS });
  });
});
