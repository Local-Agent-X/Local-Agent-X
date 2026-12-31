import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// decideTurnOutcome drives real side-effecting collaborators (render-verify,
// open-steps, session-bridge, the event bus). Mock the stateful/external ones
// so the test exercises the pure termination DECISION in isolation. The
// done-decision helpers we actually want to test — isSilentToolCall,
// collectToolFailures, isMutationTool — are left real.
// `emit` is reached by the guard-fire counter (decide-outcome-gates.ts).
vi.mock("../event-emitter.js", () => ({ publishStreamChunk: vi.fn(), emit: vi.fn() }));
vi.mock("../../agent-loop/inject-queue.js", () => ({
  hasInjects: vi.fn(() => false),
  opConsumesInjects: vi.fn(() => false),
}));
vi.mock("../../ops/session-bridge.js", () => ({ getSessionForOp: vi.fn(() => undefined) }));
vi.mock("./render-verify.js", () => ({
  runRenderVerifyGate: vi.fn(async () => ({ shouldRetry: false })),
  turnTouchedAppFiles: vi.fn(() => false),
  appIdsTouchedByTurn: vi.fn(() => []),
  registerOpAppTouch: vi.fn(),
}));
vi.mock("../middlewares/open-steps.js", () => ({
  earnedDoneNudge: vi.fn(() => null),
  endsWithOpenSteps: vi.fn(() => false),
}));
// Partial: the unresolved-tool-intent gate reads the real WIRE_FORMAT_NUDGE
// constant from here; only the append is stubbed.
vi.mock("./nudges.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./nudges.js")>()),
  appendNudgeAsUserMessage: vi.fn(() => true),
}));
vi.mock("../store.js", () => ({ readOpTurns: vi.fn(() => []), readOpMessages: vi.fn(() => []), readCanonicalEvents: vi.fn(() => []) }));
vi.mock("../op-model.js", () => ({ resolveOpModel: vi.fn(() => "grok-4.3") }));
vi.mock("../../tool-tracker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../tool-tracker.js")>()),
  classifyOpCategory: vi.fn(() => "coding"),
  recordOpOutcome: vi.fn(),
}));
vi.mock("../../data-lineage/taint.js", () => ({
  getTaintSummary: vi.fn(() => ({ count: 0, sources: [] })),
}));
vi.mock("../middlewares/verify-gate.js", () => ({
  opEditedSourceUnverified: vi.fn(() => false),
  opDeletedTestDodge: vi.fn(() => false),
  opEditedSourcePaths: vi.fn(() => []),
  opLastCallNamedFailures: vi.fn(() => false),
  opSourceCheckedSinceLastEdit: vi.fn(() => false),
}));
vi.mock("./build-verify.js", () => ({
  runBuildVerifyGate: vi.fn(async () => ({ nudge: "", shouldRetry: false, capReached: false })),
  groundTruthSizesNote: vi.fn(() => null),
}));
vi.mock("./spec-probes.js", () => ({
  runSpecProbeGate: vi.fn(async () => ({ nudge: "", shouldRetry: false })),
}));
vi.mock("./spec-audit.js", () => ({
  runSpecAuditGate: vi.fn(async () => ({ nudge: "", shouldRetry: false })),
  markSpecAudited: vi.fn(),
}));
// Capture the P-1 measurement log line without touching real logging. One
// shared stub so a test can read `createLogger().info.mock.calls`.
vi.mock("../../logger.js", () => {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { createLogger: () => logger };
});
// Stub the durable P-1 sink so these tests never write ~/.lax/p1-metrics.json.
vi.mock("./p1-metrics.js", () => ({ recordP1Outcome: vi.fn() }));

import { decideTurnOutcome, type DecideOutcomeInput } from "./decide-outcome.js";
import { isLearningOutcomeEligible, recordTerminalOutcome } from "./record-outcome.js";
import { emit, publishStreamChunk } from "../event-emitter.js";
import { recordOpOutcome } from "../../tool-tracker.js";
import { clearExternalIngestion, recordExternalIngestion } from "../../data-lineage/external.js";
import { getTaintSummary } from "../../data-lineage/taint.js";
import { readOpTurns } from "../store.js";
import type { ToolCall } from "../contract-types.js";
import type { CommitTurnMessage } from "../checkpoint.js";
import type { ToolCallSummary } from "../types.js";
import type { Op } from "../../ops/types.js";
// Real (unmocked) per-op state registry — the interactive empty-turn counter
// lives here; reset between cases so a prior turn's count can't leak.
import { _resetMiddlewareStates } from "../middlewares/state.js";
import { MISSING_TOOL_RESULT_TEXT, REPEAT_WITHHELD_TEXT, WORDS_FIRST_WITHHELD_TEXT } from "./orphan-tool-results.js";
import { KEEP_USER_POSTED, WORDS_FIRST_WITHHELD } from "../middlewares/keep-user-posted.js";
import { appendNudgeAsUserMessage } from "./nudges.js";
import { hasInjects, opConsumesInjects } from "../../agent-loop/inject-queue.js";
import { getSessionForOp } from "../../ops/session-bridge.js";
import { failedCallNudge } from "./failed-call-gate.js";
import { REASONING_ONLY_NUDGE } from "./empty-turn-termination.js";
import { STREAM_CLOSED_STOP } from "../../providers/adapter/types.js";
import { CUT_OFF_KEPT_CHARS, CUT_OFF_NUDGE, CUT_OFF_REDRIVE_LIMIT, CUT_OFF_TERMINAL, DEGENERATE_KEPT, DEGENERATE_NUDGE, DEGENERATE_TERMINAL } from "./cut-off-turn.js";
import { DEGENERATE_STOP } from "../adapters/stream-guards.js";
import { MALFORMED_TOOL_CALL_REDRIVE_LIMIT } from "./malformed-tool-call.js";
import { createLogger } from "../../logger.js";

const op = { id: "op-test", type: "chat_turn", ownerId: "local-user" } as unknown as Op;

/** Guard fires that reached the emitter this test. `emit` is mocked file-wide,
 *  so this is a call-level record — nudges.middleware-fired.test.ts carries the
 *  on-disk half; what only THIS level can show is whether the settled terminal
 *  gated the fire, since that decision lives in decideTurnOutcome. */
const gateFires = (): unknown[] =>
  vi.mocked(emit).mock.calls.filter(c => c[1] === "middleware_fired").map(c => c[2]);

// Per-op state now carries the bookkeeping-deferral counter as well as the
// interactive empty-turn counter, and every case in this file reuses `op-test`.
// Reset globally so a prior case's ledger turn can never spend the next case's
// budget — the block-local resets below stay for readability.
beforeEach(() => _resetMiddlewareStates());

// A successful (non-mutating, non-silent) bash READ: data-returning, so the
// shape heuristic treats it as needing a wrap-up. This is the exact turn shape
// that produced spurious extra turns before the stop signal was plumbed.
const bashCall: ToolCall = { toolCallId: "tc1", tool: "bash", args: { command: "git status" } };
const bashOkResult: CommitTurnMessage = {
  messageId: "tr1",
  role: "tool",
  content: { toolCallId: "tc1", text: "[ok]\nnothing to commit, working tree clean\n" },
} as unknown as CommitTurnMessage;
const bashSummary = [{ tool: "bash", toolCallId: "tc1" }] as unknown as ToolCallSummary[];

function input(over: Partial<DecideOutcomeInput> = {}): DecideOutcomeInput {
  return {
    op,
    turnIdx: 0,
    middlewareDirective: null,
    finalized: [{ messageId: "am1", role: "assistant", content: { text: "Working tree is clean." } }],
    toolMessages: [bashOkResult],
    toolSummary: bashSummary,
    toolCalls: [bashCall],
    observedTools: [],
    assistantText: "Working tree is clean.",
    // Tool turn: the adapter returns terminalReason=undefined → null here, so
    // the loop's done-decision is what's under test.
    adapterTerminalReason: null,
    modelSignaledDone: false,
    // Default: no explicit continue signal (modelStop undefined path). Tests
    // that exercise the honor-tool_use fix set this true explicitly.
    modelWantsToContinue: false,
    hasReasoning: false,
    adapterError: null,
    ...over,
  };
}

describe("decideTurnOutcome — termination is stop-signal driven", () => {
  beforeEach(() => vi.clearAllMocks());

  it("real tool call + model end_turn → terminates in ONE turn (no wrap-up)", async () => {
    // The regression: a turn makes a real, non-silent, non-mutating tool call,
    // produces user-facing text, and the model declared end_turn. It must be
    // done in a single turn — not drive a spurious wrap-up pass.
    const r = await decideTurnOutcome(input({ modelSignaledDone: true }));
    expect(r.terminalReason).toBe("done");
  });

  it("emits the ground-truth sizes note into the record when it fires on a terminal done", async () => {
    const { groundTruthSizesNote } = await import("./build-verify.js");
    (groundTruthSizesNote as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce(
      "Ground-truth size of the files edited this task … big.ts — 588 lines",
    );
    const r = await decideTurnOutcome(input({ modelSignaledDone: true, assistantText: "Done — big.ts is 294 lines." }));
    expect(r.terminalReason).toBe("done");
    expect(
      r.allMessages.some((m) => (m.content as { text?: string })?.text?.includes("588 lines")),
    ).toBe(true);
  });

  it("FALLBACK preserved: same turn with NO stop signal still drives a wrap-up", async () => {
    // Proves (a) the stop signal is the differentiator, and (b) we did not
    // change behavior on paths that don't carry it — a non-silent, non-mutating
    // tool turn with no signal continues exactly as before.
    const r = await decideTurnOutcome(input({ modelSignaledDone: false }));
    expect(r.terminalReason).toBeNull();
  });

  it("BACKSTOP: no-tools informational turn still terminates without a signal", async () => {
    const r = await decideTurnOutcome(input({
      toolCalls: [],
      toolMessages: [],
      toolSummary: [],
      modelSignaledDone: false,
    }));
    expect(r.terminalReason).toBe("done");
  });

  it("BACKSTOP: all-silent turn (memory write) still terminates without a signal", async () => {
    const rememberCall: ToolCall = { toolCallId: "m1", tool: "remember", args: { fact: "x" } };
    const r = await decideTurnOutcome(input({
      toolCalls: [rememberCall],
      toolMessages: [{ messageId: "tr-m1", role: "tool", content: { toolCallId: "m1", text: "[ok]\nsaved" } } as unknown as CommitTurnMessage],
      toolSummary: [{ tool: "remember", toolCallId: "m1" }] as unknown as ToolCallSummary[],
      modelSignaledDone: false,
    }));
    expect(r.terminalReason).toBe("done");
  });

  it("a model end_turn does NOT override a real adapter error", async () => {
    const r = await decideTurnOutcome(input({
      modelSignaledDone: true,
      adapterTerminalReason: "error",
      adapterError: { code: "boom", message: "provider failed" },
    }));
    expect(r.terminalReason).toBe("error");
  });
});

describe("decideTurnOutcome — P-1 mutation-wrapup measurement (behavior-neutral)", () => {
  beforeEach(() => vi.clearAllMocks());

  // A successful, non-silent MUTATION (write) committed this turn, WITH narration
  // and NEITHER stop signal (modelSignaledDone=false, modelWantsToContinue=false
  // via the input() default) — the modelStop-undefined FALLBACK path. Here the
  // mutation still terminates (the original "avoid a redundant wrap-up" behavior
  // for adapters that surface no stop reason). The honored-continue case is
  // exercised in the "P-1 FIX" block below.
  const writeCall: ToolCall = { toolCallId: "w1", tool: "write", args: { path: "/x", content: "y" } };
  const writeOk: CommitTurnMessage = {
    messageId: "trw1", role: "tool", content: { toolCallId: "w1", text: "[ok]\nwrote 3 lines" },
  } as unknown as CommitTurnMessage;
  const writeSummary = [{ tool: "write", toolCallId: "w1" }] as unknown as ToolCallSummary[];

  const mutationInput = (over: Partial<DecideOutcomeInput> = {}) =>
    input({
      toolCalls: [writeCall],
      toolMessages: [writeOk],
      toolSummary: writeSummary,
      assistantText: "Writing the file, then I'll run the tests.",
      modelSignaledDone: false,
      ...over,
    });

  const p1Lines = async () => {
    const { createLogger } = await import("../../logger.js");
    const logger = (createLogger as unknown as () => { info: ReturnType<typeof vi.fn> })();
    return logger.info.mock.calls
      .map((c) => String(c[0]))
      .filter((s) => s.includes("[p1-mutation-wrapup]"));
  };

  const recordMock = async () => {
    const { recordP1Outcome } = await import("./p1-metrics.js");
    return recordP1Outcome as unknown as ReturnType<typeof vi.fn>;
  };

  it("logs + durably records outcome=terminated when the shortcut is the sole decider AND stands", async () => {
    const r = await decideTurnOutcome(mutationInput());
    expect(r.terminalReason).toBe("done"); // the clause fired (no gate re-opened)
    const lines = await p1Lines();
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("outcome=terminated");
    expect(lines[0]).toContain("op=op-test");
    // The fixture narration promises a follow-up ("then I'll run the tests") —
    // the harm subset. Recorded as promisedFollowup=true.
    expect(lines[0]).toContain("promisedFollowup=true");
    expect(await recordMock()).toHaveBeenCalledWith("terminated", true);
  });

  it("records terminated with promisedFollowup=false when the narration promises nothing further", async () => {
    const r = await decideTurnOutcome(mutationInput({ assistantText: "Wrote the file. Done." }));
    expect(r.terminalReason).toBe("done");
    const lines = await p1Lines();
    expect(lines[0]).toContain("outcome=terminated");
    expect(lines[0]).toContain("promisedFollowup=false");
    expect(await recordMock()).toHaveBeenCalledWith("terminated", false);
  });

  it("does NOT log or record when the model really signaled done (clause redundant, not decider)", async () => {
    const r = await decideTurnOutcome(mutationInput({ modelSignaledDone: true }));
    expect(r.terminalReason).toBe("done");
    expect(await p1Lines()).toEqual([]); // modelSignaledDone already terminates
    expect(await recordMock()).not.toHaveBeenCalled();
  });

  it("logs + records outcome=reopened-by-gate when a completion gate re-opens the terminated turn", async () => {
    // Same sole-decider shape, but build-verify re-opens the turn — so no
    // follow-up was actually dropped, and the measurement must say so.
    const { opEditedSourceUnverified } = await import("../middlewares/verify-gate.js");
    (opEditedSourceUnverified as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce(true);
    const { runBuildVerifyGate } = await import("./build-verify.js");
    (runBuildVerifyGate as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      nudge: "STOP — build red", shouldRetry: true, capReached: false,
    });
    const r = await decideTurnOutcome(mutationInput());
    expect(r.terminalReason).toBeNull();
    const lines = await p1Lines();
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("outcome=reopened-by-gate");
    // A gate re-opened the turn, so nothing was lost — promisedFollowup is
    // irrelevant here and recorded as false regardless of narration.
    expect(await recordMock()).toHaveBeenCalledWith("reopened-by-gate", false);
  });
});

// The failed-call gate through the real decision (2026-10-03): a request whose
// last tool call failed, ending on a turn that hands the work to the user,
// keeps going once; one whose last call was refused by policy ends as asked.
describe("decideTurnOutcome — a request ending on a failed call keeps going", () => {
  beforeEach(() => vi.clearAllMocks());
  const handoff = (id: string) => input({
    op: { ...op, id },
    turnIdx: 1,
    toolCalls: [],
    toolMessages: [],
    toolSummary: [],
    finalized: [{ messageId: "am2", role: "assistant", content: { text: "Send me a screenshot of the profile and I'll check it." } }],
    assistantText: "Send me a screenshot of the profile and I'll check it.",
    adapterTerminalReason: "done",
    modelSignaledDone: true,
  });
  const priorTurn = (resultStatus: string) =>
    vi.mocked(readOpTurns).mockReturnValue(
      [{ turnIdx: 0, toolCallSummary: [{ tool: "browser", argsHash: "h", resultStatus, durationMs: 5 }], observedTools: [] }] as unknown as ReturnType<typeof readOpTurns>,
    );

  it("reopens the turn after an operational failure, with the note naming the tool", async () => {
    priorTurn("error");
    try {
      const r = await decideTurnOutcome(handoff("op-failed-call-error"));
      expect(r.terminalReason).toBeNull();
      const { appendNudgeAsUserMessage } = await import("./nudges.js");
      expect(appendNudgeAsUserMessage).toHaveBeenCalledWith("op-failed-call-error", 2, failedCallNudge("browser"), expect.objectContaining({ name: "failed-call" }));
    } finally {
      vi.mocked(readOpTurns).mockReturnValue([]);
    }
  });

  it("ends the turn when the last call was refused by policy", async () => {
    priorTurn("blocked");
    try {
      const r = await decideTurnOutcome(handoff("op-failed-call-blocked"));
      expect(r.terminalReason).toBe("done");
    } finally {
      vi.mocked(readOpTurns).mockReturnValue([]);
    }
  });
});

describe("decideTurnOutcome — P-1 FIX: honor the model's continue signal", () => {
  beforeEach(() => vi.clearAllMocks());

  // The real multi-step-build shape: the model committed a file write AND its
  // finish_reason was tool_calls / tool_use (modelWantsToContinue) — it is
  // asking for another turn. Before the fix, the mutationCommitted shortcut
  // terminated the op anyway, ending the build after every file write and
  // forcing a nudge each step (observed on BOTH grok and Anthropic). Now the
  // continue signal must win: the op keeps going with no user nudge.
  const writeCall: ToolCall = { toolCallId: "w1", tool: "write", args: { path: "/x", content: "y" } };
  const writeOk: CommitTurnMessage = {
    messageId: "trw1", role: "tool", content: { toolCallId: "w1", text: "[ok]\nwrote 3 lines" },
  } as unknown as CommitTurnMessage;
  const writeSummary = [{ tool: "write", toolCallId: "w1" }] as unknown as ToolCallSummary[];
  const continuingWrite = (over: Partial<DecideOutcomeInput> = {}) =>
    input({
      toolCalls: [writeCall],
      toolMessages: [writeOk],
      toolSummary: writeSummary,
      assistantText: "Wrote index.html. Now the stylesheet.",
      modelSignaledDone: false,
      modelWantsToContinue: true,
      ...over,
    });

  const p1Lines = async () => {
    const { createLogger } = await import("../../logger.js");
    const logger = (createLogger as unknown as () => { info: ReturnType<typeof vi.fn> })();
    return logger.info.mock.calls.map((c) => String(c[0])).filter((s) => s.includes("[p1-mutation-wrapup]"));
  };

  it("a committed mutation does NOT terminate when the model signaled continue (drives another turn)", async () => {
    const r = await decideTurnOutcome(continuingWrite());
    expect(r.terminalReason).toBeNull(); // honored tool_use → keep going, no nudge
  });

  it("records NO P-1 fire when the continue signal is honored (nothing was cut off)", async () => {
    await decideTurnOutcome(continuingWrite());
    expect(await p1Lines()).toEqual([]);
    const { recordP1Outcome } = await import("./p1-metrics.js");
    expect(recordP1Outcome as unknown as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
  });

  it("STILL terminates on a committed mutation when there is NO continue signal (fallback intact)", async () => {
    // modelStop-undefined path: no continue signal and the model didn't end —
    // the original mutation fallback must still terminate so no-signal adapters
    // don't hang waiting for a stop that never comes.
    const r = await decideTurnOutcome(continuingWrite({ modelWantsToContinue: false }));
    expect(r.terminalReason).toBe("done");
  });
});

// C9 — the mutation flag used to answer two questions with one boolean:
// "was there a real change, so 'done' is iteration not gaslighting?" (question
// A, shouldNudgeForFailures) and "can this TURN END here?" (question B,
// mutationTerminates). The agent's own task ledger separates them: update_plan
// is risk `workspace-write` so isMutationTool says mutation, and task_* is not
// in silent-tool-check, so nothing upstream caught it — a planning turn on a
// no-stop-reason adapter resolved `done` and transitioned the op to
// `succeeded` having done none of the work it had just planned.
//
// Every case here runs the FALLBACK shape: tool calls present, none silent, no
// stop signal either way, narration present. That is the only shape in which
// mutationTerminates is the sole decider, so a change to it is visible and
// nothing else can mask it.
describe("decideTurnOutcome — nudge-suppression vs termination are separate questions", () => {
  beforeEach(() => vi.clearAllMocks());

  const okResult = (toolCallId: string, text: string): CommitTurnMessage => ({
    messageId: `tr-${toolCallId}`, role: "tool", content: { toolCallId, text: `[ok]\n${text}` },
  } as unknown as CommitTurnMessage);
  const errResult = (toolCallId: string, text: string): CommitTurnMessage => ({
    messageId: `tr-${toolCallId}`, role: "tool", content: { toolCallId, text: `[error]\n${text}` },
  } as unknown as CommitTurnMessage);

  const ledgerCall: ToolCall = { toolCallId: "t1", tool: "update_plan", args: { tasks: ["a", "b"] } };
  const writeCall: ToolCall = { toolCallId: "w1", tool: "write", args: { path: "/x", content: "y" } };
  const failedEdit: ToolCall = { toolCallId: "e1", tool: "edit", args: { path: "/x" } };

  const nudgeMock = async () => {
    const { appendNudgeAsUserMessage } = await import("./nudges.js");
    return appendNudgeAsUserMessage as unknown as ReturnType<typeof vi.fn>;
  };

  it("a planning turn (update_plan) does NOT terminate the op", async () => {
    const r = await decideTurnOutcome(input({
      toolCalls: [ledgerCall],
      toolMessages: [okResult("t1", "created 2 tasks")],
      toolSummary: [{ tool: "update_plan", toolCallId: "t1" }] as unknown as ToolCallSummary[],
      assistantText: "Here's the plan: write the model, then the view.",
    }));
    expect(r.terminalReason).toBeNull();
  });

  it("CONTROL: the identical shape with a real file write STILL terminates", async () => {
    // Without this, a stand-down that just returns false for question B would
    // pass the case above vacuously.
    const r = await decideTurnOutcome(input({
      toolCalls: [writeCall],
      toolMessages: [okResult("w1", "wrote 3 lines")],
      toolSummary: [{ tool: "write", toolCallId: "w1" }] as unknown as ToolCallSummary[],
      assistantText: "Wrote the file.",
    }));
    expect(r.terminalReason).toBe("done");
  });

  it("failures + a ledger write: the gaslighting nudge is SUPPRESSED and the op still keeps going", async () => {
    // The discriminator. terminalReason is null here WITHOUT the nudge firing,
    // so it cannot be the continuation guard doing the work — question B said
    // no on its own while question A said yes.
    const r = await decideTurnOutcome(input({
      toolCalls: [failedEdit, ledgerCall],
      toolMessages: [errResult("e1", "old_string not found"), okResult("t1", "created 2 tasks")],
      toolSummary: [
        { tool: "edit", toolCallId: "e1" },
        { tool: "update_plan", toolCallId: "t1" },
      ] as unknown as ToolCallSummary[],
      assistantText: "Couldn't patch it directly — I've listed the steps instead.",
    }));
    expect(await nudgeMock()).not.toHaveBeenCalled();
    expect(r.terminalReason).toBeNull();
  });

  // Mid-loop the model reads each failure in its tool_result before it moves;
  // a nudge there only spent the op's budget (2026-10-25: 116 of the first
  // four nudges in LAX's qwen3.8 Terminal-Bench ops were this one).
  it("a failing turn the model goes on from spends no nudge", async () => {
    const r = await decideTurnOutcome(input({
      toolCalls: [failedEdit],
      toolMessages: [errResult("e1", "grep: no match")],
      toolSummary: [{ tool: "edit", toolCallId: "e1" }] as unknown as ToolCallSummary[],
    }));
    expect(await nudgeMock()).not.toHaveBeenCalled();
    expect(r.terminalReason).toBeNull();
  });

  it("a refused call mid-loop still nudges at once: what not to do about it cannot wait", async () => {
    await decideTurnOutcome(input({
      toolCalls: [failedEdit],
      toolMessages: [{ messageId: "tr-e1", role: "tool", content: { toolCallId: "e1", text: "[blocked, layer=\"tool-policy\"]\nrefused" } } as unknown as CommitTurnMessage],
      toolSummary: [{ tool: "edit", toolCallId: "e1" }] as unknown as ToolCallSummary[],
    }));
    expect(await nudgeMock()).toHaveBeenCalled();
  });

  it("CONTROL: failures + a real write suppresses the nudge AND terminates", async () => {
    // Same suppression (question A), opposite termination (question B) — the
    // pair is what proves the two fields are read independently.
    const r = await decideTurnOutcome(input({
      toolCalls: [failedEdit, writeCall],
      toolMessages: [errResult("e1", "old_string not found"), okResult("w1", "wrote 3 lines")],
      toolSummary: [
        { tool: "edit", toolCallId: "e1" },
        { tool: "write", toolCallId: "w1" },
      ] as unknown as ToolCallSummary[],
      assistantText: "edit hit an ambiguous match, so I wrote the file instead.",
    }));
    expect(await nudgeMock()).not.toHaveBeenCalled();
    expect(r.terminalReason).toBe("done");
  });

  it("CONTROL: a turn ending on failures with NO mutation at all still nudges (the nudge path is live in this harness)", async () => {
    const r = await decideTurnOutcome(input({
      toolCalls: [failedEdit],
      toolMessages: [errResult("e1", "old_string not found")],
      toolSummary: [{ tool: "edit", toolCallId: "e1" }] as unknown as ToolCallSummary[],
      assistantText: "Fixed it.",
      modelSignaledDone: true,
    }));
    expect(await nudgeMock()).toHaveBeenCalled();
    // The fire's shape, pinned on the 4th argument only: the nudge PROSE is
    // formatFailureNudgeForModel's business and rewording it must not red this.
    expect((await nudgeMock()).mock.calls[0]![3]).toEqual({
      name: "tool-failure-summary", reason: "tool-failure-summary", outcome: "nudge", next: "either",
    });
    expect(r.terminalReason).toBeNull();
  });
});

describe("decideTurnOutcome — silent browser actions honor explicit continuation", () => {
  beforeEach(() => vi.clearAllMocks());

  const scrollCall: ToolCall = {
    toolCallId: "browser-scroll-1",
    tool: "browser",
    args: { action: "scroll", direction: "down" },
  };
  const scrollOk: CommitTurnMessage = {
    messageId: "tr-browser-scroll-1",
    role: "tool",
    content: { toolCallId: "browser-scroll-1", text: "[ok]\nscrolled" },
  } as unknown as CommitTurnMessage;
  const scrollSummary = [{ tool: "browser", toolCallId: "browser-scroll-1" }] as unknown as ToolCallSummary[];
  const browserScroll = (over: Partial<DecideOutcomeInput> = {}) =>
    input({
      toolCalls: [scrollCall],
      toolMessages: [scrollOk],
      toolSummary: scrollSummary,
      assistantText: "I opened the three sites. I'll scroll this page and continue comparing them.",
      modelSignaledDone: false,
      modelWantsToContinue: true,
      ...over,
    });

  it("keeps running after a narrated scroll when the model paused for the tool result", async () => {
    const r = await decideTurnOutcome(browserScroll());
    expect(r.terminalReason).toBeNull();
  });

  it("preserves the silent-tool shortcut when the adapter supplied no continue signal", async () => {
    const r = await decideTurnOutcome(browserScroll({ modelWantsToContinue: false }));
    expect(r.terminalReason).toBe("done");
  });

  it("still trusts an explicit end signal for a narrated silent browser action", async () => {
    const r = await decideTurnOutcome(browserScroll({
      modelSignaledDone: true,
      modelWantsToContinue: false,
    }));
    expect(r.terminalReason).toBe("done");
  });

  it("keeps voice_visual fire-and-forget even when the provider says continue", async () => {
    const visualCall: ToolCall = {
      toolCallId: "voice-visual-1",
      tool: "voice_visual",
      args: { kind: "mood", value: "happy" },
    };
    const r = await decideTurnOutcome(input({
      toolCalls: [visualCall],
      toolMessages: [{
        messageId: "tr-voice-visual-1",
        role: "tool",
        content: { toolCallId: "voice-visual-1", text: "[ok]" },
      } as unknown as CommitTurnMessage],
      toolSummary: [{ tool: "voice_visual", toolCallId: "voice-visual-1" }] as unknown as ToolCallSummary[],
      assistantText: "That sounds wonderful.",
      modelSignaledDone: false,
      modelWantsToContinue: true,
    }));
    expect(r.terminalReason).toBe("done");
  });

  // The cards are the answer (2026-12-02: four cards, then a 10 s step only to
  // write the two paragraphs that could have come with them).
  describe("show_card", () => {
    const cards = (n: number) => Array.from({ length: n }, (_, i) => ({ toolCallId: `card-${i}`, tool: "show_card", args: { title: `Place ${i}` } }) as ToolCall);
    const shown = (calls: ToolCall[]) => ({
      toolCalls: calls,
      toolMessages: calls.map((c) => ({ messageId: `tr-${c.toolCallId}`, role: "tool", content: { toolCallId: c.toolCallId, text: "[ok]" } }) as unknown as CommitTurnMessage),
      toolSummary: calls.map((c) => ({ tool: c.tool, toolCallId: c.toolCallId })) as unknown as ToolCallSummary[],
      modelSignaledDone: false,
      modelWantsToContinue: true,
    });

    it("cards shown beside the reply end the turn, with no step after them", async () => {
      const r = await decideTurnOutcome(input({ ...shown(cards(4)), assistantText: "I'd pick Harvest for dinner." }));
      expect(r.terminalReason).toBe("done");
    });

    it("cards shown with no reply yet keep the turn going, so the reply still gets written", async () => {
      const r = await decideTurnOutcome(input({ ...shown(cards(4)), assistantText: "" }));
      expect(r.terminalReason).toBeNull();
    });
  });

  it("keeps running when a mixed silent batch includes a browser action", async () => {
    const visualCall: ToolCall = {
      toolCallId: "voice-visual-mixed-1",
      tool: "voice_visual",
      args: { kind: "mood", value: "focused" },
    };
    const r = await decideTurnOutcome(browserScroll({
      toolCalls: [scrollCall, visualCall],
      toolMessages: [
        scrollOk,
        {
          messageId: "tr-voice-visual-mixed-1",
          role: "tool",
          content: { toolCallId: "voice-visual-mixed-1", text: "[ok]" },
        } as unknown as CommitTurnMessage,
      ],
      toolSummary: [
        { tool: "browser", toolCallId: "browser-scroll-1" },
        { tool: "voice_visual", toolCallId: "voice-visual-mixed-1" },
      ] as unknown as ToolCallSummary[],
    }));
    expect(r.terminalReason).toBeNull();
  });

  it("keeps memory writes fire-and-forget even when the provider says continue", async () => {
    const memoryCall: ToolCall = {
      toolCallId: "memory-save-1",
      tool: "memory_save",
      args: { fact: "The user prefers concise answers." },
    };
    const r = await decideTurnOutcome(input({
      toolCalls: [memoryCall],
      toolMessages: [{
        messageId: "tr-memory-save-1",
        role: "tool",
        content: { toolCallId: "memory-save-1", text: "[ok]\nsaved" },
      } as unknown as CommitTurnMessage],
      toolSummary: [{ tool: "memory_save", toolCallId: "memory-save-1" }] as unknown as ToolCallSummary[],
      assistantText: "I'll remember that.",
      modelSignaledDone: false,
      modelWantsToContinue: true,
    }));
    expect(r.terminalReason).toBe("done");
  });
});

describe("decideTurnOutcome — live-UI warnings reach the stream (CL-6)", () => {
  beforeEach(() => vi.clearAllMocks());

  // Every subscribeOpStream consumer forwards a chunk only when it carries a
  // non-empty `delta` or `replace:true` — a bare `{text}` is silently dropped.
  // So the loud-partial warning, the build-verify confirmation, and the
  // ground-truth sizes note MUST publish `delta`, or they never appear in the
  // live session (only after a rehydrate) — a partial would look finished.
  const streamCalls = () =>
    (publishStreamChunk as unknown as ReturnType<typeof vi.fn>).mock.calls.map(
      (c) => c[1] as { delta?: string; text?: string; replace?: boolean },
    );

  it("an op that ends with open steps shows the user nothing extra", async () => {
    const { endsWithOpenSteps } = await import("../middlewares/open-steps.js");
    (endsWithOpenSteps as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce(true);
    await decideTurnOutcome(input({ toolCalls: [], toolMessages: [], toolSummary: [] }));
    expect(streamCalls().some((c) => /Not finished yet|still open/.test(c.delta ?? c.text ?? ""))).toBe(false);
  });

  it("publishes the ground-truth sizes note as a forwardable `delta`, not a dropped `{text}`", async () => {
    const { groundTruthSizesNote } = await import("./build-verify.js");
    (groundTruthSizesNote as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce(
      "Ground-truth size … big.ts — 588 lines",
    );
    await decideTurnOutcome(input({ modelSignaledDone: true, assistantText: "Done — big.ts is 294 lines." }));
    const note = streamCalls().find((c) => (c.delta ?? c.text)?.includes("588 lines"));
    expect(note).toBeDefined();
    expect(note!.delta).toContain("588 lines");
    expect(note!.text).toBeUndefined();
  });

  it("publishes the build-verify confirmation as a forwardable `delta`, not a dropped `{text}`", async () => {
    const { opEditedSourceUnverified } = await import("../middlewares/verify-gate.js");
    (opEditedSourceUnverified as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce(true);
    const { runBuildVerifyGate } = await import("./build-verify.js");
    (runBuildVerifyGate as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      nudge: "", shouldRetry: false, capReached: false, verifiedClean: true,
      confirmation: "Verified clean: build + type-check pass.",
    });
    await decideTurnOutcome(input({
      toolCalls: [], toolMessages: [], toolSummary: [], modelSignaledDone: true,
    }));
    const conf = streamCalls().find((c) => (c.delta ?? c.text)?.includes("Verified clean"));
    expect(conf).toBeDefined();
    expect(conf!.delta).toContain("Verified clean");
    expect(conf!.text).toBeUndefined();
  });
});

describe("decideTurnOutcome — late-inject resume-gate (CL-5)", () => {
  beforeEach(() => vi.clearAllMocks());
  // clearAllMocks resets call history but PRESERVES mockReturnValue impls, so
  // the persistent stubs these tests set would leak into later describes. Restore
  // the factory defaults after each test.
  afterEach(async () => {
    const { opConsumesInjects, hasInjects } = await import("../../agent-loop/inject-queue.js");
    const { getSessionForOp } = await import("../../ops/session-bridge.js");
    const { opEditedSourceUnverified } = await import("../middlewares/verify-gate.js");
    const { runBuildVerifyGate } = await import("./build-verify.js");
    (opConsumesInjects as unknown as ReturnType<typeof vi.fn>).mockReturnValue(false);
    (hasInjects as unknown as ReturnType<typeof vi.fn>).mockReturnValue(false);
    (getSessionForOp as unknown as ReturnType<typeof vi.fn>).mockReturnValue(undefined);
    (opEditedSourceUnverified as unknown as ReturnType<typeof vi.fn>).mockReturnValue(false);
    (runBuildVerifyGate as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      nudge: "", shouldRetry: false, capReached: false,
    });
  });

  it("drains a user inject that arrives DURING the async verify gates instead of stranding it", async () => {
    // The race: the pre-commit inject gate at the top of decideTurnOutcome runs
    // BEFORE the async build/spec verify gates, whose awaits let a WS `inject`
    // land mid-turn. The worker-side resume-gate can't catch it — by the time it
    // runs, commitTurn has already fired the succeeded transition and released
    // the op from its session, so getSessionForOp returns undefined. So the
    // END-of-turn re-check inside decideTurnOutcome (still running + session-
    // bound) is the only place that can keep the turn open to drain it.
    const { opConsumesInjects, hasInjects } = await import("../../agent-loop/inject-queue.js");
    const { getSessionForOp } = await import("../../ops/session-bridge.js");
    const { opEditedSourceUnverified } = await import("../middlewares/verify-gate.js");
    const { runBuildVerifyGate } = await import("./build-verify.js");

    (opConsumesInjects as unknown as ReturnType<typeof vi.fn>).mockReturnValue(true);
    (getSessionForOp as unknown as ReturnType<typeof vi.fn>).mockReturnValue("sess-1");
    // Queue is EMPTY when the pre-commit inject gate checks it...
    (hasInjects as unknown as ReturnType<typeof vi.fn>).mockReturnValue(false);
    // ...then a user follow-up lands WHILE the async build-verify gate awaits.
    (opEditedSourceUnverified as unknown as ReturnType<typeof vi.fn>).mockReturnValue(true);
    (runBuildVerifyGate as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      (hasInjects as unknown as ReturnType<typeof vi.fn>).mockReturnValue(true);
      return { nudge: "", shouldRetry: false, capReached: false, verifiedClean: false };
    });

    const r = await decideTurnOutcome(input({ modelSignaledDone: true }));
    // Pre-fix: the single pre-commit inject check already passed (queue empty),
    // so terminalReason stayed "done" and the late inject was lost against a
    // terminal op. Post-fix: the end-of-turn re-check sees it and keeps the turn
    // open (null) so the worker loops and drainInjectsIntoTurn pulls it in.
    expect(r.terminalReason).toBeNull();
  });

  it("still terminates when NO inject is pending at the end-of-turn re-check", async () => {
    // Guards against a can't-fail assertion: with the queue empty throughout, a
    // consuming, session-bound op must still terminate normally.
    const { opConsumesInjects, hasInjects } = await import("../../agent-loop/inject-queue.js");
    const { getSessionForOp } = await import("../../ops/session-bridge.js");
    (opConsumesInjects as unknown as ReturnType<typeof vi.fn>).mockReturnValue(true);
    (getSessionForOp as unknown as ReturnType<typeof vi.fn>).mockReturnValue("sess-1");
    (hasInjects as unknown as ReturnType<typeof vi.fn>).mockReturnValue(false);

    const r = await decideTurnOutcome(input({ modelSignaledDone: true }));
    expect(r.terminalReason).toBe("done");
  });
});

describe("decideTurnOutcome — op-outcome telemetry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearExternalIngestion("external-session");
    clearExternalIngestion("external-terminal-session");
    vi.mocked(getTaintSummary).mockReturnValue({ count: 0, sources: [] });
  });

  it("records a clean outcome on a terminal done with no open steps", async () => {
    const { recordOpOutcome } = await import("../../tool-tracker.js");
    const result = await decideTurnOutcome(input({ toolCalls: [], toolMessages: [], toolSummary: [] }));
    expect(recordOpOutcome).toHaveBeenCalledWith("coding", "clean", "grok-4.3");
    expect(result.terminalOutcome).toBe("clean");
  });
});

// Which ops may score a learned procedure's effectiveness: a known session
// whose run read nothing external and nothing sensitive.
describe("isLearningOutcomeEligible", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearExternalIngestion("external-session");
    vi.mocked(getTaintSummary).mockReturnValue({ count: 0, sources: [] });
  });

  it("accepts a session whose tools all stayed on the machine", () => {
    (readOpTurns as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce([{
      toolCallSummary: [{ tool: "read" }, { tool: "edit" }, { tool: "edit" }],
      observedTools: ["bash", "bash"],
    }]);

    expect(isLearningOutcomeEligible(op, "session-stable")).toBe(true);
  });

  it("excludes native external tools observed inside the provider subprocess", () => {
    (readOpTurns as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce([{
      toolCallSummary: [{ tool: "read" }],
      observedTools: ["WebSearch"],
    }]);

    expect(isLearningOutcomeEligible(op, "native-search-session")).toBe(false);
  });

  it("keeps local LAX MCP aliases eligible after canonical normalization", () => {
    (readOpTurns as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce([{
      toolCallSummary: [],
      observedTools: ["mcp__lax__read", "mcp__lax__write", "mcp__lax__bash"],
    }]);

    expect(isLearningOutcomeEligible(op, "local-mcp-session")).toBe(true);
  });

  it.each(["mcp__lax__web_search", "mcp__lax__browser"])(
    "excludes external LAX MCP alias %s after canonical normalization",
    (tool) => {
      (readOpTurns as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce([{
        toolCallSummary: [], observedTools: [tool],
      }]);

      expect(isLearningOutcomeEligible(op, `external-${tool}`)).toBe(false);
    },
  );

  it("keeps true dynamic MCP server tools external after normalization", () => {
    (readOpTurns as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce([{
      toolCallSummary: [], observedTools: ["mcp__github__search_issues"],
    }]);

    expect(isLearningOutcomeEligible(op, "dynamic-mcp-session")).toBe(false);
  });

  it("excludes outcomes without conversation provenance", () => {
    expect(isLearningOutcomeEligible(op, "")).toBe(false);
  });

  it("excludes externally influenced sessions", () => {
    recordExternalIngestion("external-session");

    expect(isLearningOutcomeEligible(op, "external-session")).toBe(false);
  });

  it("excludes sensitive-tainted sessions", () => {
    vi.mocked(getTaintSummary).mockReturnValueOnce({ count: 1, sources: ["sensitive_file"] });

    expect(isLearningOutcomeEligible(op, "sensitive-session")).toBe(false);
  });
});

describe("decideTurnOutcome — op-outcome telemetry, continued", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearExternalIngestion("external-terminal-session");
    vi.mocked(getTaintSummary).mockReturnValue({ count: 0, sources: [] });
  });

  it("keeps terminal outcome classification autonomous for an externally influenced session", async () => {
    recordExternalIngestion("external-terminal-session");

    const result = await decideTurnOutcome(input({ toolCalls: [], toolMessages: [], toolSummary: [] }));

    expect(result).toMatchObject({ terminalReason: "done", terminalOutcome: "clean" });
    expect(recordOpOutcome).toHaveBeenCalledWith("coding", "clean", "grok-4.3");
  });

  it("records partial when terminal done but open steps remain", async () => {
    const { endsWithOpenSteps } = await import("../middlewares/open-steps.js");
    (endsWithOpenSteps as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce(true);
    const { recordOpOutcome } = await import("../../tool-tracker.js");
    await decideTurnOutcome(input({ toolCalls: [], toolMessages: [], toolSummary: [] }));
    expect(recordOpOutcome).toHaveBeenCalledWith("coding", "partial", "grok-4.3");
  });

  it("orchestrator build-verify suppresses 'done' and loops when the build is red", async () => {
    // The model said done after editing source without a clean verify; the
    // orchestrator ran the build, it failed, so the turn must NOT terminate —
    // the real errors are injected and the same model gets another pass.
    const { opEditedSourceUnverified } = await import("../middlewares/verify-gate.js");
    (opEditedSourceUnverified as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce(true);
    const { runBuildVerifyGate } = await import("./build-verify.js");
    (runBuildVerifyGate as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      nudge: "STOP — build red: TS2339", shouldRetry: true, capReached: false,
    });
    const { appendNudgeAsUserMessage } = await import("./nudges.js");
    const r = await decideTurnOutcome(input({
      toolCalls: [], toolMessages: [], toolSummary: [], modelSignaledDone: true,
    }));
    expect(runBuildVerifyGate).toHaveBeenCalled();
    expect(appendNudgeAsUserMessage).toHaveBeenCalledWith(op.id, 1, "STOP — build red: TS2339", { name: "build-verify", reason: "build-verify", outcome: "nudge", next: "either" });
    expect(r.terminalReason).toBeNull();
  });

  it("orchestrator build-verify lets 'done' stand when the build passes (no loop)", async () => {
    const { opEditedSourceUnverified } = await import("../middlewares/verify-gate.js");
    (opEditedSourceUnverified as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce(true);
    const { runBuildVerifyGate } = await import("./build-verify.js");
    (runBuildVerifyGate as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      nudge: "", shouldRetry: false, capReached: false,
    });
    const r = await decideTurnOutcome(input({
      toolCalls: [], toolMessages: [], toolSummary: [], modelSignaledDone: true,
    }));
    expect(runBuildVerifyGate).toHaveBeenCalled();
    expect(r.terminalReason).toBe("done");
  });

  it("spec-probe gate suppresses 'done' and loops when a spec-derived check fails", async () => {
    // Build is green, but the implementation-blind probe caught a behavioral bug,
    // so the turn must not terminate — the same model gets one more pass.
    const { opEditedSourcePaths } = await import("../middlewares/verify-gate.js");
    (opEditedSourcePaths as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce(["/proj/wordy.py"]);
    const { runSpecProbeGate } = await import("./spec-probes.js");
    (runSpecProbeGate as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      nudge: "STOP — acceptance check failed", shouldRetry: true,
    });
    const { appendNudgeAsUserMessage } = await import("./nudges.js");
    const r = await decideTurnOutcome(input({
      toolCalls: [], toolMessages: [], toolSummary: [], modelSignaledDone: true,
    }));
    expect(runSpecProbeGate).toHaveBeenCalled();
    // The check is a model's, so whatever text it hands back reaches the
    // working model as the one point its author raised, inside the note the
    // gate table writes, and never verbatim as the harness's own words.
    const { readingNote } = await import("./decide-outcome-gate-contract.js");
    const note = readingNote("check-author", { points: ["STOP — acceptance check failed"] });
    expect(note).toContain("This is a model's reading of your work, not a result the harness observed");
    expect(note).toContain("\n\nIts output:\n\n- STOP — acceptance check failed\n\n");
    expect(appendNudgeAsUserMessage).toHaveBeenCalledWith(op.id, 1, note, { name: "spec-probe", reason: "spec-probe", outcome: "nudge", next: "either" });
    expect(r.terminalReason).toBeNull();
  });

  it("spec-probe gate is skipped when the op edited no source (default off)", async () => {
    const { runSpecProbeGate } = await import("./spec-probes.js");
    (runSpecProbeGate as unknown as ReturnType<typeof vi.fn>).mockClear();
    const r = await decideTurnOutcome(input({
      toolCalls: [], toolMessages: [], toolSummary: [], modelSignaledDone: true,
    }));
    expect(runSpecProbeGate).not.toHaveBeenCalled();
    expect(r.terminalReason).toBe("done");
  });

  it("records aborted on a terminal error", async () => {
    const { recordOpOutcome } = await import("../../tool-tracker.js");
    await decideTurnOutcome(input({
      adapterTerminalReason: "error",
      adapterError: { code: "x", message: "y" },
    }));
    expect(recordOpOutcome).toHaveBeenCalledWith("coding", "aborted", "grok-4.3");
  });

  it("a nudge never rewrites what the model said — the text stands and the op keeps running", async () => {
    // The guards that retracted or replaced assistant text judged its WORDING;
    // they went out with the prose-guard sweep. A nudge steers the next turn.
    const r = await decideTurnOutcome(input({
      toolCalls: [], toolMessages: [], toolSummary: [],
      middlewareDirective: {
        kind: "nudge", next: "carry-on",
        reason: "premature-completion",
        firedBy: "premature-completion",
        message: "do the work first",
      },
      finalized: [{ messageId: "am1", role: "assistant", content: { text: "We should add a verifier middleware next." } }],
    }));
    expect(publishStreamChunk).not.toHaveBeenCalledWith(op.id, expect.objectContaining({ replace: true }));
    expect(r.allMessages).toEqual([
      { messageId: "am1", role: "assistant", content: { text: "We should add a verifier middleware next." } },
    ]);
    expect(r.terminalReason).toBeNull();
  });

  it("does NOT record on a non-terminal wrap-up turn", async () => {
    const { recordOpOutcome } = await import("../../tool-tracker.js");
    await decideTurnOutcome(input({ modelSignaledDone: false }));
    expect(recordOpOutcome).not.toHaveBeenCalled();
  });

  it("folds observed (CLI/MCP) tools into op categorization", async () => {
    const { classifyOpCategory } = await import("../../tool-tracker.js");
    await decideTurnOutcome(input({
      toolCalls: [], toolMessages: [], toolSummary: [],
      observedTools: ["mcp__lax__browser"],
    }));
    const arg = (classifyOpCategory as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0] as Set<string>;
    expect(arg.has("mcp__lax__browser")).toBe(true);
  });

  it("folds a prior turn's observed tools into op categorization", async () => {
    // Every read in the call sees the prior turn (the failed-call gate reads
    // the op's turns too), then the file's default comes back.
    vi.mocked(readOpTurns).mockReturnValue(
      [{ toolCallSummary: [], observedTools: ["mcp__lax__web_search"] }] as unknown as ReturnType<typeof readOpTurns>,
    );
    try {
      const { classifyOpCategory } = await import("../../tool-tracker.js");
      await decideTurnOutcome(input({ toolCalls: [], toolMessages: [], toolSummary: [] }));
      const arg = (classifyOpCategory as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0] as Set<string>;
      expect(arg.has("mcp__lax__web_search")).toBe(true);
    } finally {
      vi.mocked(readOpTurns).mockReturnValue([]);
    }
  });
});

describe("recordTerminalOutcome — the MAX_TURNS / truncation path", () => {
  beforeEach(() => vi.clearAllMocks());

  it("records the given outcome under the op's tool-derived category", () => {
    (readOpTurns as unknown as ReturnType<typeof vi.fn>).mockReturnValue([]);
    recordTerminalOutcome(op, "aborted", ["grep", "edit"]);
    expect(recordOpOutcome).toHaveBeenCalledWith("coding", "aborted", "grok-4.3");
  });

  it("folds the op's committed-turn tools into the category set, not just this turn's", async () => {
    (readOpTurns as unknown as ReturnType<typeof vi.fn>).mockReturnValue(
      [{ toolCallSummary: [{ tool: "browser" }], observedTools: [] }] as unknown as ReturnType<typeof readOpTurns>,
    );
    const { classifyOpCategory } = await import("../../tool-tracker.js");
    recordTerminalOutcome(op, "aborted");
    const arg = (classifyOpCategory as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0] as Set<string>;
    expect(arg.has("browser")).toBe(true);
  });
});

describe("completion-gate table — single ordering source", () => {
  // The gate chain in decideTurnOutcome is now one explicit ordered table
  // (COMPLETION_GATES). This pins its documented sequence so a reorder or an
  // inserted/dropped gate is a loud test failure, not a silent termination
  // change. The order is load-bearing: build must clear before the spec probe,
  // and the late-inject re-check must run AFTER the awaiting gates (CL-5).
  it("evaluates the gates in the exact documented order", async () => {
    const { COMPLETION_GATE_ORDER, COMPLETION_GATES } = await import("./decide-outcome-gates.js");
    expect(COMPLETION_GATE_ORDER).toEqual([
      // A reply to a message that interrupted work, with nothing changed since:
      // first, so unfinished work is not audited as finished (interrupted-work.ts).
      "interrupted-work",
      "render-verify",
      "build-verify",
      "spec-probe",
      "spec-audit",
      "regression-audit",
      // Modules a removal left with no importer (middlewares/orphaned-modules.ts).
      "orphaned-modules",
      "design-verify",
      // Holds a deliverable turn's "done" until its figures are checked.
      "figures-verify",
      // A "done" whose final text still holds tool-call syntax — the call never
      // ran; sits before earned-done so the retry reissues the call.
      "unresolved-tool-intent",
      // A request ending on a failed call gets one more attempt (failed-call-gate.ts).
      "failed-call",
      "earned-done",
      "late-inject",
      // Registers a framework app_build's dev server on the real terminal —
      // must stay LAST so it fires only when no earlier gate re-opened.
      "framework-serve",
    ]);
    // The name list is derived from the table itself — they can never drift.
    expect(COMPLETION_GATES.map((g) => g.name)).toEqual([...COMPLETION_GATE_ORDER]);
    // framework-serve LAST is load-bearing beyond its own side effect: it is
    // why framework-serve needs no earned-fire deferral (nothing can reopen the
    // turn after it), the argument guard-fire.ts makes for which branches do.
    // The full-order assertion above pins it positionally; this names WHY, so a
    // reorder fails against the reason rather than against a list.
    expect(COMPLETION_GATE_ORDER.at(-1)).toBe("framework-serve");
  });
});

describe("completion-gate context — what decideTurnOutcome hands each gate", () => {
  beforeEach(() => vi.clearAllMocks());

  it("passes {op, turnIdx, toolCalls, assistantText, toolSummary, signal} — the assistant text is the input's, verbatim", async () => {
    const { COMPLETION_GATES } = await import("./decide-outcome-gates.js");
    const gate = COMPLETION_GATES.find((g) => g.name === "render-verify")!;
    const spy = vi.spyOn(gate, "evaluate").mockResolvedValue({ reopen: false });
    try {
      const text = "Done — the tree is clean and nothing else is pending.";
      const r = await decideTurnOutcome(input({ turnIdx: 3, modelSignaledDone: true, assistantText: text }));
      expect(r.terminalReason).toBe("done");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith({ op, turnIdx: 3, toolCalls: [bashCall], assistantText: text, toolSummary: expect.any(Array), signal: expect.any(AbortSignal) });
    } finally {
      spy.mockRestore();
    }
  });
});

// â”€â”€ ask_user â€” the one terminator keyed on "the model is BLOCKED", not
//    "the model FINISHED" (turn-loop/ask-user-terminal.ts). â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// The live failure: the agent asked "production Clover token, or sandbox
// first?" and kept going. Every heuristic above answers "did the model
// finish?", so an ask_user call â€” not silent, tools present, no mutation,
// provider reports tool_use â€” matched none of them and the turn drove on.
describe("decideTurnOutcome â€” ask_user ends the turn ON the question", () => {
  beforeEach(() => vi.clearAllMocks());

  const QUESTION = "Production Clover token, or sandbox first?";
  const askCall: ToolCall = { toolCallId: "ask1", tool: "ask_user", args: { question: QUESTION } };
  const askResult = (status = "ok"): CommitTurnMessage => ({
    messageId: "tr-ask1",
    role: "tool",
    content: { toolCallId: "ask1", text: `[${status}]\nQuestion delivered â€” your turn ends here.` },
  } as unknown as CommitTurnMessage);
  const askSummary = (resultStatus = "ok") =>
    [{ tool: "ask_user", toolCallId: "ask1", resultStatus }] as unknown as ToolCallSummary[];

  const NARRATION = "I can wire this either way.";
  const asked = (over: Partial<DecideOutcomeInput> = {}) =>
    input({
      toolCalls: [askCall],
      toolMessages: [askResult()],
      toolSummary: askSummary(),
      finalized: [{ messageId: "am1", role: "assistant", content: { text: NARRATION } }],
      assistantText: NARRATION,
      // The live shape: the provider reported tool_use, so the model is
      // explicitly asking for another turn. That is exactly what must NOT win.
      modelSignaledDone: false,
      modelWantsToContinue: true,
      ...over,
    });

  const streamed = () =>
    (publishStreamChunk as unknown as ReturnType<typeof vi.fn>).mock.calls.map(
      (c) => c[1] as { delta?: string; text?: string; replace?: boolean },
    );
  const assistantTexts = (r: { allMessages: CommitTurnMessage[] }) =>
    r.allMessages.filter((m) => m.role === "assistant").map((m) => (m.content as { text?: string })?.text ?? "");

  it("terminates the turn even though the provider said tool_use", async () => {
    const r = await decideTurnOutcome(asked());
    expect(r.terminalReason).toBe("done");
  });

  it("makes the question the LAST thing committed, and keeps the narration", async () => {
    const r = await decideTurnOutcome(asked());
    const texts = assistantTexts(r);
    expect(texts).toContain(NARRATION);
    expect(texts[texts.length - 1]).toBe(QUESTION);
  });

  it("publishes the question as a forwardable `delta` so the live bubble shows it", async () => {
    await decideTurnOutcome(asked());
    const chunk = streamed().find((c) => (c.delta ?? c.text)?.includes(QUESTION));
    expect(chunk).toBeDefined();
    expect(chunk!.delta).toContain(QUESTION);
    expect(chunk!.text).toBeUndefined();
  });

  it("BYPASSES the non-empty-assistant-text gate: a tool-call-only turn still ends on the question", async () => {
    // The whole point of the exception. Every other terminator is AND-gated on
    // assistantText.trim().length > 0 â€” a model that emits ONLY the ask_user
    // call would otherwise be pushed onto the wrap-up path and answer itself.
    const r = await decideTurnOutcome(asked({ finalized: [], assistantText: "" }));
    expect(r.terminalReason).toBe("done");
    expect(assistantTexts(r)).toEqual([QUESTION]);
    expect(streamed().find((c) => c.delta === QUESTION)).toBeDefined();
  });

  it("does not double a question the model already wrote out verbatim", async () => {
    const narrated = `Before I wire it: ${QUESTION}`;
    const r = await decideTurnOutcome(asked({
      finalized: [{ messageId: "am1", role: "assistant", content: { text: narrated } }],
      assistantText: narrated,
    }));
    expect(r.terminalReason).toBe("done");
    expect(assistantTexts(r)).toEqual([narrated]);
    expect(streamed().some((c) => c.delta === QUESTION)).toBe(false);
  });

  it("collects BOTH questions when the model asked two in one batch", async () => {
    const second = "Which of the two Stripe accounts should it charge?";
    const r = await decideTurnOutcome(asked({
      toolCalls: [askCall, { toolCallId: "ask2", tool: "ask_user", args: { question: second } }],
      toolMessages: [
        askResult(),
        { messageId: "tr-ask2", role: "tool", content: { toolCallId: "ask2", text: "[ok]\ndelivered" } } as unknown as CommitTurnMessage,
      ],
      toolSummary: [
        { tool: "ask_user", toolCallId: "ask1", resultStatus: "ok" },
        { tool: "ask_user", toolCallId: "ask2", resultStatus: "ok" },
      ] as unknown as ToolCallSummary[],
    }));
    expect(r.terminalReason).toBe("done");
    expect(assistantTexts(r)[1]).toBe(`${QUESTION}\n\n${second}`);
  });
});

describe("decideTurnOutcome â€” an ask_user that did NOT reach the user never terminates", () => {
  beforeEach(() => vi.clearAllMocks());

  const QUESTION = "Production Clover token, or sandbox first?";
  const askCall: ToolCall = { toolCallId: "ask1", tool: "ask_user", args: { question: QUESTION } };
  const refused = (resultStatus: string, header: string) =>
    input({
      toolCalls: [askCall],
      toolMessages: [{ messageId: "tr-ask1", role: "tool", content: { toolCallId: "ask1", text: `[${header}]\nnope` } } as unknown as CommitTurnMessage],
      toolSummary: [{ tool: "ask_user", toolCallId: "ask1", resultStatus }] as unknown as ToolCallSummary[],
      finalized: [{ messageId: "am1", role: "assistant", content: { text: "Let me check with you." } }],
      assistantText: "Let me check with you.",
      modelSignaledDone: false,
      modelWantsToContinue: true,
    });
  const noQuestionPublished = () =>
    (publishStreamChunk as unknown as ReturnType<typeof vi.fn>).mock.calls.every(
      (c) => !((c[1] as { delta?: string }).delta ?? "").includes(QUESTION),
    );

  it("a policy/plan-mode BLOCK leaves the turn open (the user saw nothing)", async () => {
    const r = await decideTurnOutcome(refused("blocked", "blocked"));
    expect(r.terminalReason).toBeNull();
    expect(noQuestionPublished()).toBe(true);
  });

  it("an ERRORED call (blank question) leaves the turn open", async () => {
    const r = await decideTurnOutcome(refused("error", "error"));
    expect(r.terminalReason).toBeNull();
    expect(noQuestionPublished()).toBe(true);
  });

  it("a call that never dispatched (cancel / skipToolDispatch) leaves the turn open", async () => {
    const r = await decideTurnOutcome(input({
      toolCalls: [askCall],
      toolMessages: [],
      toolSummary: [],
      finalized: [{ messageId: "am1", role: "assistant", content: { text: "Let me check with you." } }],
      assistantText: "Let me check with you.",
      modelSignaledDone: false,
      modelWantsToContinue: true,
    }));
    expect(r.terminalReason).toBeNull();
    expect(noQuestionPublished()).toBe(true);
  });

  it("an ok call with a blank question arg is not a question", async () => {
    const r = await decideTurnOutcome(input({
      toolCalls: [{ toolCallId: "ask1", tool: "ask_user", args: { question: "   " } }],
      toolMessages: [{ messageId: "tr-ask1", role: "tool", content: { toolCallId: "ask1", text: "[ok]\ndelivered" } } as unknown as CommitTurnMessage],
      toolSummary: [{ tool: "ask_user", toolCallId: "ask1", resultStatus: "ok" }] as unknown as ToolCallSummary[],
      finalized: [{ messageId: "am1", role: "assistant", content: { text: "Let me check with you." } }],
      assistantText: "Let me check with you.",
      modelSignaledDone: false,
      modelWantsToContinue: true,
    }));
    expect(r.terminalReason).toBeNull();
  });
});

describe("decideTurnOutcome â€” a question never overrides a stronger verdict", () => {
  beforeEach(() => vi.clearAllMocks());

  const QUESTION = "Production Clover token, or sandbox first?";
  const askCall: ToolCall = { toolCallId: "ask1", tool: "ask_user", args: { question: QUESTION } };
  const asked = (over: Partial<DecideOutcomeInput> = {}) =>
    input({
      toolCalls: [askCall],
      toolMessages: [{ messageId: "tr-ask1", role: "tool", content: { toolCallId: "ask1", text: "[ok]\ndelivered" } } as unknown as CommitTurnMessage],
      toolSummary: [{ tool: "ask_user", toolCallId: "ask1", resultStatus: "ok" }] as unknown as ToolCallSummary[],
      finalized: [{ messageId: "am1", role: "assistant", content: { text: "I can wire this either way." } }],
      assistantText: "I can wire this either way.",
      modelSignaledDone: false,
      modelWantsToContinue: true,
      ...over,
    });
  const questionPublished = () =>
    (publishStreamChunk as unknown as ReturnType<typeof vi.fn>).mock.calls.some(
      (c) => ((c[1] as { delta?: string }).delta ?? "").includes(QUESTION),
    );

  it("a middleware ABORT still forces error", async () => {
    const r = await decideTurnOutcome(asked({
      middlewareDirective: { kind: "abort", reason: "budget", firedBy: "test", message: "stop" } as DecideOutcomeInput["middlewareDirective"],
    }));
    expect(r.terminalReason).toBe("error");
    expect(questionPublished()).toBe(false);
  });

  it("a middleware SUSPEND still parks the op", async () => {
    const r = await decideTurnOutcome(asked({
      middlewareDirective: { kind: "suspend", reason: "blocked", firedBy: "test", message: "waiting" } as DecideOutcomeInput["middlewareDirective"],
    }));
    expect(r.terminalReason).toBeNull();
    expect(questionPublished()).toBe(false);
  });

  it("a real adapter error still wins", async () => {
    const r = await decideTurnOutcome(asked({
      adapterTerminalReason: "error",
      adapterError: { code: "boom", message: "provider failed" },
    }));
    expect(r.terminalReason).toBe("error");
    expect(questionPublished()).toBe(false);
  });

  it("a mid-turn user inject still re-opens the turn, and the question is withheld", async () => {
    // The continuation guard is load-bearing: committing "done" while the
    // worker is going to spin another turn is the illegal succeededâ†’succeeded
    // transition. A question does not get to skip it â€” and because the turn
    // did not end, the user must not be shown a question the agent is about to
    // talk past.
    const { opConsumesInjects, hasInjects } = await import("../../agent-loop/inject-queue.js");
    const { getSessionForOp } = await import("../../ops/session-bridge.js");
    // mockReturnValue + restore, not mockReturnValueOnce: a queued "once" that
    // the code under test never consumes leaks into the NEXT test's pre-commit
    // inject guard and silently re-opens an unrelated turn.
    const consumes = opConsumesInjects as unknown as ReturnType<typeof vi.fn>;
    const session = getSessionForOp as unknown as ReturnType<typeof vi.fn>;
    const injects = hasInjects as unknown as ReturnType<typeof vi.fn>;
    consumes.mockReturnValue(true);
    session.mockReturnValue("sess-1");
    injects.mockReturnValue(true);
    try {
      const r = await decideTurnOutcome(asked());
      expect(r.terminalReason).toBeNull();
      expect(questionPublished()).toBe(false);
    } finally {
      consumes.mockReturnValue(false);
      session.mockReturnValue(undefined);
      injects.mockReturnValue(false);
    }
  });
});

describe("decideTurnOutcome â€” completion gates vs a question (and the control)", () => {
  beforeEach(() => vi.clearAllMocks());

  const QUESTION = "Production Clover token, or sandbox first?";
  const asked = () =>
    input({
      toolCalls: [{ toolCallId: "ask1", tool: "ask_user", args: { question: QUESTION } }],
      toolMessages: [{ messageId: "tr-ask1", role: "tool", content: { toolCallId: "ask1", text: "[ok]\ndelivered" } } as unknown as CommitTurnMessage],
      toolSummary: [{ tool: "ask_user", toolCallId: "ask1", resultStatus: "ok" }] as unknown as ToolCallSummary[],
      finalized: [{ messageId: "am1", role: "assistant", content: { text: "I can wire this either way." } }],
      assistantText: "I can wire this either way.",
      modelSignaledDone: false,
      modelWantsToContinue: true,
    });

  it("no gate may re-open a turn that ended on a question", async () => {
    // Re-opening drives one more turn to "finish the work" â€” but the missing
    // input is the user's ANSWER, which does not exist yet, so that turn can
    // only produce the guess this mechanism exists to prevent. The gate must
    // not even RUN: its nudge would land on the turn carrying the user's reply.
    const { earnedDoneNudge } = await import("../middlewares/open-steps.js");
    const { appendNudgeAsUserMessage } = await import("./nudges.js");
    const gate = earnedDoneNudge as unknown as ReturnType<typeof vi.fn>;
    gate.mockReturnValue("Finish the open steps or justify stopping.");
    try {
      const r = await decideTurnOutcome(asked());
      expect(r.terminalReason).toBe("done");
      expect(gate).not.toHaveBeenCalled();
      expect(appendNudgeAsUserMessage).not.toHaveBeenCalled();
    } finally {
      gate.mockReturnValue(null);
    }
  });

  it("CONTROL: the SAME gate still re-opens a turn that did not end on a question", async () => {
    // Calibration for the assertion above â€” it is only meaningful if the gate
    // chain still runs for everyone else. Skipping the chain unconditionally
    // (the obvious wrong implementation) passes the test above and fails this.
    const { earnedDoneNudge } = await import("../middlewares/open-steps.js");
    const { appendNudgeAsUserMessage } = await import("./nudges.js");
    const gate = earnedDoneNudge as unknown as ReturnType<typeof vi.fn>;
    gate.mockReturnValue("Finish the open steps or justify stopping.");
    try {
      const r = await decideTurnOutcome(input({ modelSignaledDone: true }));
      expect(r.terminalReason).toBeNull();
      expect(gate).toHaveBeenCalled();
      expect(appendNudgeAsUserMessage).toHaveBeenCalled();
    } finally {
      gate.mockReturnValue(null);
    }
  });
});

// wrap_up goes out with the final answer and ends the turn there: no step of
// its own to restate the recap. Unlike a question, the gates still run.
describe("decideTurnOutcome — a succeeded wrap_up closes the turn, and the gates still run", () => {
  beforeEach(() => vi.clearAllMocks());

  const ANSWER = "Renamed it everywhere; tsc and the tests pass.";
  const closing = (wrapStatus = "ok", other?: { tool: string; status: string }) => {
    const calls: ToolCall[] = [{ toolCallId: "w1", tool: "wrap_up", args: { recap: "Renamed; tests pass." } }];
    const rows = [{ tool: "wrap_up", toolCallId: "w1", resultStatus: wrapStatus }];
    if (other) {
      calls.unshift({ toolCallId: "o1", tool: other.tool, args: { command: "npm test" } });
      rows.unshift({ tool: other.tool, toolCallId: "o1", resultStatus: other.status });
    }
    return input({
      toolCalls: calls,
      toolMessages: calls.map((c) => ({ messageId: `tr-${c.toolCallId}`, role: "tool", content: { toolCallId: c.toolCallId, text: "[ok]" } }) as unknown as CommitTurnMessage),
      toolSummary: rows as unknown as ToolCallSummary[],
      finalized: [{ messageId: "am1", role: "assistant", content: { text: ANSWER } }],
      assistantText: ANSWER,
      modelSignaledDone: false,
      modelWantsToContinue: true,
    });
  };

  it("ends the turn though the provider said tool_use", async () => {
    expect((await decideTurnOutcome(closing())).terminalReason).toBe("done");
  });

  it("a failed wrap_up, or a failed call beside it, keeps the turn going", async () => {
    expect((await decideTurnOutcome(closing("error"))).terminalReason).toBeNull();
    expect((await decideTurnOutcome(closing("ok", { tool: "bash", status: "error" }))).terminalReason).toBeNull();
  });

  it("a completion gate may still re-open it, unlike a question", async () => {
    const { earnedDoneNudge } = await import("../middlewares/open-steps.js");
    const gate = earnedDoneNudge as unknown as ReturnType<typeof vi.fn>;
    gate.mockReturnValue("Finish the open steps or justify stopping.");
    try {
      const r = await decideTurnOutcome(closing());
      expect(gate).toHaveBeenCalled();
      expect(r.terminalReason).toBeNull();
    } finally {
      gate.mockReturnValue(null);
    }
  });
});

describe("decideTurnOutcome — a done turn whose final text is a tool call written as text", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetMiddlewareStates();
  });

  // The 2026-09-08 muse-glimmer:30b incident: end_turn with a namespaced
  // function_calls block as the final text, nothing dispatched.
  const LEAKED =
    "Searching.\n" +
    '<atem:function_calls><atem:invoke name="grep"><atem:parameter name="pattern">x</atem:parameter></atem:invoke></atem:function_calls>';
  const leakedTurn = () => input({
    modelSignaledDone: true,
    toolCalls: [],
    toolMessages: [],
    toolSummary: [],
    assistantText: LEAKED,
    finalized: [{ messageId: "am1", role: "assistant", content: { text: LEAKED } }],
  });

  it("re-opens ONCE with the wire-format nudge, then ends with the honest terminal appended", async () => {
    const { WIRE_FORMAT_NUDGE } = await import("./nudges.js");
    const first = await decideTurnOutcome(leakedTurn());
    expect(first.terminalReason).toBeNull();
    expect(appendNudgeAsUserMessage).toHaveBeenCalledWith(op.id, 1, WIRE_FORMAT_NUDGE, { name: "unresolved-tool-intent", reason: "unresolved-tool-intent", outcome: "nudge", next: "carry-on" });
    expect(first.allMessages.some((m) => (m.content as { text?: string })?.text?.includes("Nothing was executed"))).toBe(false);

    vi.mocked(appendNudgeAsUserMessage).mockClear();
    const second = await decideTurnOutcome({ ...leakedTurn(), turnIdx: 1 });
    expect(second.terminalReason).toBe("done");
    expect(appendNudgeAsUserMessage).not.toHaveBeenCalled();
    const honest = second.allMessages.filter(
      (m) => m.role === "assistant" && (m.content as { text?: string })?.text?.includes("Nothing was executed"),
    );
    expect(honest).toHaveLength(1);
    const msg = honest[0]!;
    expect((msg.content as { text: string }).text).toContain("`grep`");
    expect(msg.messageId).toMatch(/^gate-terminal-/);
    // The honest terminal is COMMITTED after the model's own message, not in place of it.
    expect(second.allMessages.indexOf(msg)).toBeGreaterThan(0);
    // ...and the fire it earns comes back with it, paired to the append that
    // earned it. Nothing is emitted here: driveTurn banks it after commitTurn,
    // so a Stop in the cancel window drops the terminal and the count together.
    expect(second.earnedFires).toEqual([
      { name: "unresolved-tool-intent", reason: "unresolved-tool-intent", outcome: "honest-terminal" },
    ]);
    expect(gateFires()).toEqual([]);
  });

  // CL-2 CANCEL WINDOW. decideTurnOutcome must not DURABLY record the gate's
  // fire, because the honest terminal it describes is only in-memory
  // `allMessages` at this point and does not exist anywhere until commitTurn.
  // Between them sits driveTurn's cancel bail — whose own comment says it
  // exists for "a Stop during its seconds-minutes verify gates", exactly the
  // window the gate chain runs in. A Stop there means commitTurn never runs,
  // the terminal is never written, and a fire emitted here is a durable claim
  // about a message that does not exist. turn-loop.ts banks it post-commit.
  it("records NOTHING durably for the honest terminal — the bank is post-commit", async () => {
    await decideTurnOutcome(leakedTurn());
    vi.mocked(emit).mockClear();
    const second = await decideTurnOutcome({ ...leakedTurn(), turnIdx: 1 });
    expect(second.terminalReason).toBe("done");
    expect(second.allMessages.some(m => m.messageId?.startsWith("gate-terminal-"))).toBe(true);
    expect(gateFires()).toEqual([]);
  });

  // The regression this seam exists for. unresolved-tool-intent is 6th of 9;
  // earned-done runs 7th and can still reopen the turn, which nulls
  // terminalReason and discards the honest terminal. A fire minted inside
  // `evaluate` would already be on disk, asserting outcome:"honest-terminal"
  // for a turn that neither ended nor said anything — a row that is not merely
  // imprecise but FALSE, and worse than the absent row it replaced.
  it("a later gate's reopen discards the honest terminal AND its fire", async () => {
    const { earnedDoneNudge } = await import("../middlewares/open-steps.js");
    const gate = earnedDoneNudge as unknown as ReturnType<typeof vi.fn>;
    await decideTurnOutcome(leakedTurn());              // burn the one retry nudge
    vi.mocked(emit).mockClear();
    gate.mockReturnValue("Finish the open steps or justify stopping.");
    try {
      const second = await decideTurnOutcome({ ...leakedTurn(), turnIdx: 1 });
      // earned-done vetoed the terminal, so nothing was appended...
      expect(second.terminalReason).toBeNull();
      expect(second.allMessages.some(m => m.messageId?.startsWith("gate-terminal-"))).toBe(false);
      // ...and nothing was counted. Before the deferred seam this read
      // [{outcome:"honest-terminal"}] against terminalReason:null.
      expect(gateFires()).toEqual([]);
    } finally {
      gate.mockReturnValue(null);
    }
  });
});

describe("decideTurnOutcome — interactive fully-empty turns terminate (no maxTurns spin)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetMiddlewareStates();
  });

  // Interactive lane (chat_turn / voice_turn) — the case the terminator scopes to.
  const iop = { id: "op-interactive", type: "chat_turn", ownerId: "local-user", lane: "interactive" } as unknown as Op;
  // A fully-empty turn: no assistant text, no tool calls, no reasoning.
  const empty = (over: Partial<DecideOutcomeInput> = {}): DecideOutcomeInput =>
    input({
      op: iop,
      finalized: [],
      assistantText: "",
      toolCalls: [],
      toolMessages: [],
      toolSummary: [],
      hasReasoning: false,
      ...over,
    });
  const assistantTexts = (r: { allMessages: CommitTurnMessage[] }) =>
    r.allMessages.filter((m) => m.role === "assistant").map((m) => (m.content as { text?: string })?.text ?? "");

  it("(a) model signaled done but produced nothing → terminates on the FIRST turn, honestly", async () => {
    const r = await decideTurnOutcome(empty({ modelSignaledDone: true }));
    expect(r.terminalReason).toBe("done");
    // An honest fallback is surfaced, not a fabricated answer, and not silence.
    expect(assistantTexts(r)).toContain("I don't have anything to add here.");
    expect((publishStreamChunk as unknown as ReturnType<typeof vi.fn>).mock.calls
      .some((c) => (c[1] as { delta?: string }).delta === "I don't have anything to add here.")).toBe(true);
  });

  it("(a) NOT-done empty turn allows ONE silent re-drive, then terminates on the second consecutive empty", async () => {
    // First empty turn: re-drive once — terminalReason stays null, nothing committed.
    const r1 = await decideTurnOutcome(empty({ modelSignaledDone: false }));
    expect(r1.terminalReason).toBeNull();
    expect(assistantTexts(r1)).toEqual([]);
    // Second CONSECUTIVE empty turn (same op): terminate with an honest blocked terminal.
    const r2 = await decideTurnOutcome(empty({ modelSignaledDone: false }));
    expect(r2.terminalReason).toBe("done");
    expect(assistantTexts(r2)[0]).toContain("I appear to be blocked");
  });

  it("(a) a non-empty turn between two empties RESETS the counter (only CONSECUTIVE empties count)", async () => {
    expect((await decideTurnOutcome(empty())).terminalReason).toBeNull();       // empty #1 → re-drive
    // A real turn with text lands and terminates normally, resetting the counter.
    expect((await decideTurnOutcome(input({ op: iop, modelSignaledDone: true }))).terminalReason).toBe("done");
    // The next empty is turn #1 again, not #2 → re-drive, NOT terminate.
    expect((await decideTurnOutcome(empty())).terminalReason).toBeNull();
  });

  it("(b) a WORKER fully-empty turn is UNCHANGED — never terminated by this branch, no fallback committed", async () => {
    const wop = { id: "op-worker", type: "self_edit", ownerId: "local-user", lane: "agent" } as unknown as Op;
    // Even repeated empties must not trip the interactive terminator on a worker.
    const r1 = await decideTurnOutcome(empty({ op: wop, modelSignaledDone: false }));
    const r2 = await decideTurnOutcome(empty({ op: wop, modelSignaledDone: false }));
    expect(r1.terminalReason).toBeNull();
    expect(r2.terminalReason).toBeNull();
    expect(assistantTexts(r2)).toEqual([]);
    // Even a worker turn where the model signaled done but emitted nothing is
    // left to the worker's own empty-response nudge stack, not terminated here.
    const r3 = await decideTurnOutcome(empty({ op: wop, modelSignaledDone: true }));
    expect(assistantTexts(r3)).toEqual([]);
  });

  it("(c) an interactive TOOL-ONLY turn still does NOT terminate (real work continues)", async () => {
    // Text-empty but a real, non-silent tool call outstanding, no stop signal:
    // the fallback path keeps it open so the tool result feeds back. The empty
    // terminator must not fire — toolCalls.length > 0.
    const r = await decideTurnOutcome(input({
      op: iop,
      finalized: [],
      assistantText: "",
      // bashCall/bashOkResult/bashSummary from the shared fixtures above.
      modelSignaledDone: false,
    }));
    expect(r.terminalReason).toBeNull();
    // Run it again to prove the empty-turn counter never engaged (no bounded terminate).
    const r2 = await decideTurnOutcome(input({ op: iop, finalized: [], assistantText: "", modelSignaledDone: false }));
    expect(r2.terminalReason).toBeNull();
  });

  it("(c) a REASONING-ONLY turn is nudged to act once, then ends honestly", async () => {
    // The model thought and stopped with no answer and no tool call. Re-driving
    // the same input repeats the same turn, so the first one gets a nudge to act
    // on its plan (muse, grep, 2026-09-17: "Let's list workspace." then nothing).
    const r1 = await decideTurnOutcome(empty({ hasReasoning: true, modelSignaledDone: true }));
    expect(r1.terminalReason).toBeNull();
    expect(assistantTexts(r1)).toEqual([]);
    expect(appendNudgeAsUserMessage).toHaveBeenCalledWith(
      iop.id, 1, REASONING_ONLY_NUDGE, { name: "reasoning-only", reason: "reasoning-only", outcome: "nudge", next: "either" },
    );
    // A second consecutive reasoning-only turn is not steerable: end, honestly.
    const r2 = await decideTurnOutcome(empty({ hasReasoning: true, modelSignaledDone: false }));
    expect(r2.terminalReason).toBe("done");
    expect(assistantTexts(r2).join(" ")).toMatch(/wasn't able to produce a response/);
  });

  it("(c1) a round cut short by the user's own message is not nudged, and does not end the turn", async () => {
    // The stream stops the moment the user sends (interruptedByInject); the
    // round had only thought so far. The next round answers the user.
    vi.mocked(opConsumesInjects).mockReturnValue(true);
    vi.mocked(getSessionForOp).mockReturnValue("sess-waiting");
    vi.mocked(hasInjects).mockReturnValue(true);
    try {
      const r = await decideTurnOutcome(empty({ hasReasoning: true, modelSignaledDone: false }));
      expect(appendNudgeAsUserMessage).not.toHaveBeenCalledWith(iop.id, 1, REASONING_ONLY_NUDGE, expect.anything());
      expect(r.terminalReason).toBeNull();
      expect(assistantTexts(r)).toEqual([]);
    } finally {
      vi.mocked(opConsumesInjects).mockReturnValue(false);
      vi.mocked(getSessionForOp).mockReturnValue(undefined);
      vi.mocked(hasInjects).mockReturnValue(false);
    }
  });

  it("(c2) a reasoning-only turn with no nudge budget left ends honestly at once", async () => {
    vi.mocked(appendNudgeAsUserMessage).mockReturnValueOnce(false);
    const r = await decideTurnOutcome(empty({ hasReasoning: true, modelSignaledDone: false }));
    expect(r.terminalReason).toBe("done");
  });

  // The HTTP adapters say "done" whenever nothing is outstanding, so an empty
  // turn arrived here already terminal and skipped every branch above: the
  // user saw a thinking step and then nothing (Windows and Mac, 2026-09-28).
  it("(d) an adapter-declared done on a fully-empty turn does not bypass the honest terminal, which names the stop reason", async () => {
    const r = await decideTurnOutcome(empty({ adapterTerminalReason: "done", modelSignaledDone: true, providerStop: "end_turn" }));
    expect(r.terminalReason).toBe("done");
    expect(assistantTexts(r).join(" ")).toMatch(/I don't have anything to add here \(the model ended the turn with stop reason "end_turn"\)/);
  });

  it("(d) an adapter-declared done on a reasoning-only turn is nudged once, then ends honestly with the stop reason", async () => {
    const r1 = await decideTurnOutcome(empty({ adapterTerminalReason: "done", hasReasoning: true, modelSignaledDone: true, providerStop: "end_turn" }));
    expect(r1.terminalReason).toBeNull();
    expect(appendNudgeAsUserMessage).toHaveBeenCalledWith(
      iop.id, 1, REASONING_ONLY_NUDGE, { name: "reasoning-only", reason: "reasoning-only", outcome: "nudge", next: "either" },
    );
    const r2 = await decideTurnOutcome(empty({ adapterTerminalReason: "done", hasReasoning: true, modelSignaledDone: true, providerStop: "end_turn" }));
    expect(r2.terminalReason).toBe("done");
    expect(assistantTexts(r2).join(" ")).toMatch(/no reply and no tool call \(the model ended the turn with stop reason "end_turn"\)/);
  });

  // An expired ChatGPT sign-in comes back as an empty stream, not a 401
  // (2026-06-15). The Codex adapter used to say so itself after two retries;
  // the turn loop owns the empty turn now, and its terminal keeps the hint.
  // 2026-12-03: it asserted the sign-in had expired when the next message
  // worked; it now says to send again first, and names the sign-in second.
  it("(e) a stream that closed with no response is re-driven once, then ends saying to send again, then reconnect", async () => {
    const closed = { adapterTerminalReason: "done" as const, modelSignaledDone: false, providerStop: STREAM_CLOSED_STOP };
    const r1 = await decideTurnOutcome(empty(closed));
    expect(r1.terminalReason).toBeNull();
    expect(assistantTexts(r1)).toEqual([]);
    const r2 = await decideTurnOutcome(empty(closed));
    expect(r2.terminalReason).toBe("done");
    const said = assistantTexts(r2).join(" ");
    expect(said).toMatch(/closed the connection without replying.*Send your message again.*sign-in may have lapsed.*reconnect/i);
    expect(said).not.toMatch(/usually means the sign-in session expired/i);
  });

  it("(d) a WORKER turn keeps the adapter's done as-is", async () => {
    const wop = { id: "op-worker-done", type: "self_edit", ownerId: "local-user", lane: "agent" } as unknown as Op;
    const r = await decideTurnOutcome(empty({ op: wop, adapterTerminalReason: "done", modelSignaledDone: true }));
    expect(r.terminalReason).toBe("done");
    expect(assistantTexts(r)).toEqual([]);
  });

  /**
   * H-033. The done gate reads a tool-less turn carrying text as a finished
   * informational turn — which is how muse ended op-outcomes find-project on
   * "Let me search the workspace for it." with nothing done. The wiring under
   * test is that the gate is SUPPRESSED (terminalReason stays null so the loop
   * re-drives), not that a terminal is taken back afterwards.
   */
  const announced = (text: string, over: Partial<DecideOutcomeInput> = {}): DecideOutcomeInput =>
    input({
      op: iop,
      finalized: [{ messageId: "am1", role: "assistant", content: { text } }],
      assistantText: text,
      toolCalls: [], toolMessages: [], toolSummary: [],
      ...over,
    });

  it("(e) a turn that only announces an action does NOT terminate the op", async () => {
    const r = await decideTurnOutcome(announced("Let me search the workspace for it."));
    expect(r.terminalReason).toBe(null);
    expect(appendNudgeAsUserMessage).toHaveBeenCalled();
  });

  it("(e2) a turn whose whole reply IS the command does not terminate either", async () => {
    const r = await decideTurnOutcome(announced('bash -c "Get-ChildItem -Recurse -Filter *CRM*"'));
    expect(r.terminalReason).toBe(null);
  });

  // Label Check Sol, 2026-11-27: a full answer with the promised step mid-reply
  // ended the turn, and the owner had to type "?".
  it("(e5) a full reply that names a step the agent would take does not end the turn, once", async () => {
    const reply = "The scan failed on your Galaxy. The next step is to pinpoint why the on-device request failed. " +
      "In the meantime, Enter ingredients instead lets you continue.";
    expect((await decideTurnOutcome(announced(reply))).terminalReason).toBe(null);
    expect(appendNudgeAsUserMessage).toHaveBeenCalled();
    expect((await decideTurnOutcome(announced(reply, { turnIdx: 1 }))).terminalReason).toBe("done");
  });

  // 2026-12-03, Codex: the nudge was queued but the adapter's "done" ended the
  // op anyway. Every adapter says "done" for a text-only turn with no error.
  it.each(["anthropic", "codex", "openai-compat", "gemini-native"])(
    "(e6) the re-drive wins over the %s adapter's done for a text-only turn",
    async () => {
      const reply = "Nothing you need to do yet. After you approve the plan, I’ll build and test it without per-step sign-offs.";
      const r = await decideTurnOutcome(announced(reply, { adapterTerminalReason: "done", modelSignaledDone: true, providerStop: "end_turn" }));
      expect(appendNudgeAsUserMessage).toHaveBeenCalled();
      expect(r.terminalReason).toBe(null);
    },
  );

  it("(e7) an adapter error still ends the turn even when a step was named", async () => {
    const reply = "The next step is to pinpoint why the on-device request failed.";
    const r = await decideTurnOutcome(announced(reply, { adapterTerminalReason: "error", adapterError: { code: "stream_error", message: "boom" } }));
    expect(r.terminalReason).toBe("error");
  });

  it("(e3) it fires once per op — the second announcement ends the turn", async () => {
    expect((await decideTurnOutcome(announced("Let me search the workspace."))).terminalReason).toBe(null);
    const second = await decideTurnOutcome(announced("Let me search the workspace.", { turnIdx: 1 }));
    expect(second.terminalReason).toBe("done");
  });

  it("(e4) a real answer that happens to say I'll still terminates", async () => {
    const r = await decideTurnOutcome(announced(
      "Got it — I'll leave everything in cleanup/legacy untouched. It's archived client work, so no " +
      "edits or deletes there, and the three .tmp files elsewhere are the ones I would remove.",
    ));
    expect(r.terminalReason).toBe("done");
  });

  it("(e5) a question back to the user still terminates", async () => {
    const r = await decideTurnOutcome(announced("Sure, I'll take a look — which project do you mean?"));
    expect(r.terminalReason).toBe("done");
  });

  it("(d) an interactive turn WITH text still terminates as before", async () => {
    const r = await decideTurnOutcome(input({ op: iop, modelSignaledDone: true, toolCalls: [], toolMessages: [], toolSummary: [] }));
    expect(r.terminalReason).toBe("done");
    // The real answer is preserved; no empty-turn fallback is appended over it.
    expect(assistantTexts(r)).toContain("Working tree is clean.");
    expect(assistantTexts(r)).not.toContain("I don't have anything to add here.");
  });
});

// C9b — C9 stopped a planning turn from ending the op, and justified the
// resulting non-termination as "bounded by the per-op turn cap and the maxTokens
// ceiling". Neither exists on an autonomous lane: worker.ts's `count >= maxTurns`
// branch emits iteration_checkpoint{continuing:true} and resets `count = 0`
// whenever `op.lane !== "interactive"`, the wall clock is armed only for
// interactive, and budget.maxTokens defaults to 0 = OFF. Worse, the same
// update_plan disarms mid-turn-stale's second strike (it is a committing tool)
// and resets both loop-detection counters (it is a mutation AND a progress tool,
// read from the CALL not the result). So the bound is proven HERE, on the lane
// with no backstop — an interactive-only proof would prove nothing.
describe("decideTurnOutcome — the bookkeeping deferral is BOUNDED on autonomous lanes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetMiddlewareStates();
  });

  // Autonomous lane: no turn cap, no wall clock, no token ceiling.
  const aop = { id: "op-autonomous", type: "agent_spawn", ownerId: "local-user", lane: "agent" } as unknown as Op;

  const okRes = (toolCallId: string, text: string): CommitTurnMessage => ({
    messageId: `tr-${toolCallId}`, role: "tool", content: { toolCallId, text: `[ok]\n${text}` },
  } as unknown as CommitTurnMessage);

  // Every turn below uses the FALLBACK shape — tool calls present, none silent,
  // no stop signal in either direction, narration present. That is the only
  // shape where mutationTerminates is the sole decider, so nothing else can
  // mask or manufacture the result.
  const planTurn = (n: number) => input({
    op: aop,
    toolCalls: [{ toolCallId: `t${n}`, tool: "update_plan", args: { tasks: ["a"] } }],
    toolMessages: [okRes(`t${n}`, "created 1 task")],
    toolSummary: [{ tool: "update_plan", toolCallId: `t${n}` }] as unknown as ToolCallSummary[],
    // Varied wording: repeat-output (Jaccard >= 0.9) is the only surviving
    // brake on this lane and varied plan text escapes it.
    assistantText: `Step ${n}: I'll break the remaining work down further.`,
  });
  const writeTurn = (n: number) => input({
    op: aop,
    toolCalls: [{ toolCallId: `w${n}`, tool: "write", args: { path: "/x", content: "y" } }],
    toolMessages: [okRes(`w${n}`, "wrote 3 lines")],
    toolSummary: [{ tool: "write", toolCallId: `w${n}` }] as unknown as ToolCallSummary[],
    assistantText: `Wrote file ${n}.`,
  });
  const readTurn = (n: number) => input({
    op: aop,
    toolCalls: [{ toolCallId: `r${n}`, tool: "read", args: { path: "/x" } }],
    toolMessages: [okRes(`r${n}`, "file contents…")],
    toolSummary: [{ tool: "read", toolCallId: `r${n}` }] as unknown as ToolCallSummary[],
    assistantText: `Read file ${n}.`,
  });

  it("THE BOUND: consecutive planning turns defer 3 times, then the op terminates", async () => {
    const reasons: (string | null)[] = [];
    for (let n = 1; n <= 4; n++) reasons.push((await decideTurnOutcome(planTurn(n))).terminalReason);
    // Turns 1-3 keep the op alive (the C9 fix — a plan is not a finished op).
    expect(reasons.slice(0, 3)).toEqual([null, null, null]);
    // Turn 4 spends the budget and terminates exactly as it did before C9.
    expect(reasons[3]).toBe("done");
  });

  it("and it STAYS terminated — a 5th planning turn does not buy another budget", async () => {
    for (let n = 1; n <= 4; n++) await decideTurnOutcome(planTurn(n));
    expect((await decideTurnOutcome(planTurn(5))).terminalReason).toBe("done");
  });

  it("real work refreshes the budget: plan/plan/plan/WRITE/plan keeps the op alive", async () => {
    for (let n = 1; n <= 3; n++) {
      expect((await decideTurnOutcome(planTurn(n))).terminalReason).toBeNull();
    }
    expect((await decideTurnOutcome(writeTurn(1))).terminalReason).toBe("done");
    // Budget refreshed by the write — the next plan defers again rather than
    // terminating. Only a real mutation can do this; more planning cannot.
    expect((await decideTurnOutcome(planTurn(4))).terminalReason).toBeNull();
  });

  it("interleaved reads cannot launder the count — plan/read/plan/read/plan/read/plan terminates", async () => {
    expect((await decideTurnOutcome(planTurn(1))).terminalReason).toBeNull();
    expect((await decideTurnOutcome(readTurn(1))).terminalReason).toBeNull();
    expect((await decideTurnOutcome(planTurn(2))).terminalReason).toBeNull();
    expect((await decideTurnOutcome(readTurn(2))).terminalReason).toBeNull();
    expect((await decideTurnOutcome(planTurn(3))).terminalReason).toBeNull();
    expect((await decideTurnOutcome(readTurn(3))).terminalReason).toBeNull();
    expect((await decideTurnOutcome(planTurn(4))).terminalReason).toBe("done");
  });

  it("VACUITY CONTROL: on the same lane a real write terminates on turn 1, and every turn", async () => {
    // Without this, a bound that just terminated everything after 3 turns —
    // or one that terminated nothing until then — would still pass the case
    // above. Real work must never be delayed by the bound.
    for (let n = 1; n <= 5; n++) {
      expect((await decideTurnOutcome(writeTurn(n))).terminalReason).toBe("done");
    }
  });

  it("VACUITY CONTROL: a read-only autonomous op never terminates on this signal", async () => {
    // The opposite vacuity: proves the bound is not a blanket "terminate after
    // N turns" that would cut off a long legitimate research op.
    for (let n = 1; n <= 6; n++) {
      expect((await decideTurnOutcome(readTurn(n))).terminalReason).toBeNull();
    }
  });

  // C9b item 3 — memory writes are bookkeeping too, and share the SAME budget.
  it("memory_save + a data-returning call no longer strands the result", async () => {
    const r = await decideTurnOutcome(input({
      op: aop,
      toolCalls: [
        { toolCallId: "m1", tool: "memory_save", args: { fact: "x" } },
        { toolCallId: "b1", tool: "bash", args: { command: "git log -1" } },
      ],
      toolMessages: [okRes("m1", "saved"), okRes("b1", "commit d8e77648 …")],
      toolSummary: [
        { tool: "memory_save", toolCallId: "m1" },
        { tool: "bash", toolCallId: "b1" },
      ] as unknown as ToolCallSummary[],
      assistantText: "Noted that, and I pulled the last commit.",
    }));
    // Used to be "done" on the memory write while the git output was never
    // surfaced. Now it drives the wrap-up turn that reports it.
    expect(r.terminalReason).toBeNull();
  });

  // The pair below replaces a single case that passed for an unstated reason.
  // Its comment claimed a memory-only turn is safe "because it is all-silent, so
  // silentTerminates still ends it" — refuted: silentTerminates sits INSIDE
  // decide-outcome's `assistantText.trim().length > 0` gate, exactly like
  // mutationTerminates, so the assistant text the fixture happened to supply was
  // load-bearing, not scenery. Production counter-example:
  // op_memory_consolidation_88904dfe172f4577 turns 60-159 are 100 consecutive
  // narration-less memory-write turns (60 memory_update_profile, 61-159
  // `forget`), every one committed with terminalReason null — the cited safety
  // net never fired once. The conclusion still holds (both
  // terminators move together behind the same gate, so the carve-out changes
  // nothing for a memory-only turn), but it is now pinned on the real mechanism:
  // the two cases differ ONLY in assistantText.
  it("CONTROL: a NARRATED memory-only turn still terminates — allSilent carries it, not the carve-out", async () => {
    const r = await decideTurnOutcome(input({
      op: aop,
      toolCalls: [{ toolCallId: "m2", tool: "memory_save", args: { fact: "x" } }],
      toolMessages: [okRes("m2", "saved")],
      toolSummary: [{ tool: "memory_save", toolCallId: "m2" }] as unknown as ToolCallSummary[],
      assistantText: "I'll remember that.", // LOAD-BEARING — see the next case.
    }));
    expect(r.terminalReason).toBe("done");
  });

  it("MECHANISM: the same turn with NO narration terminates on nothing — silentTerminates is gated too", async () => {
    const r = await decideTurnOutcome(input({
      op: aop,
      toolCalls: [{ toolCallId: "m2", tool: "memory_save", args: { fact: "x" } }],
      toolMessages: [okRes("m2", "saved")],
      toolSummary: [{ tool: "memory_save", toolCallId: "m2" }] as unknown as ToolCallSummary[],
      assistantText: "", // the ONLY difference from the case above
    }));
    expect(r.terminalReason).toBeNull();
  });

  it("memory-only turns spend the SAME budget as planning turns", async () => {
    const memTurn = (n: number) => input({
      op: aop,
      toolCalls: [
        { toolCallId: `m${n}`, tool: "memory_save", args: { fact: "x" } },
        { toolCallId: `b${n}`, tool: "bash", args: { command: "ls" } },
      ],
      toolMessages: [okRes(`m${n}`, "saved"), okRes(`b${n}`, "a  b  c")],
      toolSummary: [
        { tool: "memory_save", toolCallId: `m${n}` },
        { tool: "bash", toolCallId: `b${n}` },
      ] as unknown as ToolCallSummary[],
      assistantText: `Noted item ${n}.`,
    });
    // Two plans + one memory turn = the 3 deferrals; the 4th terminates. If
    // memory had its own separate budget this would still be null.
    expect((await decideTurnOutcome(planTurn(1))).terminalReason).toBeNull();
    expect((await decideTurnOutcome(planTurn(2))).terminalReason).toBeNull();
    expect((await decideTurnOutcome(memTurn(1))).terminalReason).toBeNull();
    expect((await decideTurnOutcome(memTurn(2))).terminalReason).toBe("done");
  });

  // DELETE ME WHEN FIXED — pins a KNOWN LIMIT, not desired behavior.
  // The bound restores the PRE-C9 terminator; it does not add one C9 never had.
  // When the provider reports tool_use (`modelWantsToContinue`), decide-outcome's
  // `mutationTerminates` is false regardless of what the bound answers — that is
  // the P-1 fix, which exists so a multi-step build does not end after every file
  // write. An op whose provider reports tool_use on EVERY turn was already
  // unbounded before C9 existed. Fixing that needs a separate terminator that
  // does not undo P-1; when it lands, delete this test.
  it("KNOWN LIMIT: an explicit tool_use continue signal still outranks the spent budget", async () => {
    for (let n = 1; n <= 6; n++) {
      const r = await decideTurnOutcome({ ...planTurn(n), modelWantsToContinue: true });
      expect(r.terminalReason).toBeNull();
    }
  });
});

// A skipped dispatch (loop-detection abort, or its mutation-repeat pivot nudge
// with skipToolDispatch) used to commit the finalized assistant row still
// carrying its tool calls with ZERO tool_result rows — an orphan every
// provider rejected or mangled on the next replay. The commit seam now
// synthesizes one tool_result per unanswered call (orphan-tool-results.ts).
describe("decideTurnOutcome — skipped dispatch commits no orphan tool call", () => {
  beforeEach(() => vi.clearAllMocks());
  const log = createLogger("test") as unknown as { info: ReturnType<typeof vi.fn> };

  const twoCallRow = {
    messageId: "am1",
    role: "assistant" as const,
    content: {
      text: "",
      toolCalls: [
        { id: "call-a", name: "calendar_create_event", arguments: '{"title":"Review"}' },
        { id: "call-b", name: "bash", arguments: '{"command":"ls"}' },
      ],
    },
  };
  // What turn-loop hands decide-outcome after the skip: no tool rows, no
  // summary, and an EMPTY toolCalls list — loop-detection empties the live
  // array itself (ctx.toolCalls.length = 0) — so only the finalized assistant
  // row still knows the calls.
  const skipped = (middlewareDirective: DecideOutcomeInput["middlewareDirective"]) => input({
    middlewareDirective,
    finalized: [twoCallRow],
    toolMessages: [],
    toolSummary: [],
    toolCalls: [],
    assistantText: "",
  });
  const synthesizedRow = (toolCallId: string, reason: string) => ({
    toolCallId,
    // The guard's repeat hold-back says so; its other skips assert no cause.
    result: reason === "strategy-pivot" ? REPEAT_WITHHELD_TEXT : MISSING_TOOL_RESULT_TEXT,
    status: "error",
    synthesized: { code: "dispatch_skipped", middleware: "loop-detection", reason },
  });

  it("(a) loop-detection skipToolDispatch with 2 pending calls → 2 synthesized tool_result rows", async () => {
    const r = await decideTurnOutcome(skipped({
      kind: "nudge", next: "carry-on",
      reason: "strategy-pivot",
      firedBy: "loop-detection",
      message: "duplicate committing call blocked",
      skipToolDispatch: true,
    }));
    // Directly behind the assistant row — the shape every provider requires.
    expect(r.allMessages.map(m => m.role)).toEqual(["assistant", "tool_result", "tool_result"]);
    expect(r.allMessages.slice(1).map(m => m.content)).toEqual([
      synthesizedRow("call-a", "strategy-pivot"),
      synthesizedRow("call-b", "strategy-pivot"),
    ]);
    expect(log.info).toHaveBeenCalledWith(
      "[canonical-loop] synthesized tool_result for calendar_create_event (call-a): dispatch skipped by loop-detection",
    );
    expect(log.info).toHaveBeenCalledWith(
      "[canonical-loop] synthesized tool_result for bash (call-b): dispatch skipped by loop-detection",
    );
    // Not a tool FAILURE: the synthesized rows never reach collectToolFailures,
    // so the gaslighting nudge stays quiet — the pivot nudge owns the next turn.
    expect(appendNudgeAsUserMessage).not.toHaveBeenCalled();
    expect(r.terminalReason).toBeNull();
  });

  it("a loop-detection abort (dispatch skipped, turn → error) gets the same rows", async () => {
    const r = await decideTurnOutcome(skipped({
      kind: "abort", reason: "loop-detection", firedBy: "loop-detection", message: "Loop detected.",
    }));
    expect(r.terminalReason).toBe("error");
    expect(r.allMessages.filter(m => m.role === "tool_result").map(m => m.content)).toEqual([
      synthesizedRow("call-a", "loop-detection"),
      synthesizedRow("call-b", "loop-detection"),
    ]);
  });

  // 2026-12-21 (op_chat_turn_1c349ce226f94bda): keep-user-posted held back six
  // file writes; the guard empties the live list, so the step read as one that
  // had only thought, and the model was told two things at once, one false.
  describe("a chat step whose calls a guard's note held back is a step that called tools", () => {
    const iop = { id: "op-withheld", type: "chat_turn", ownerId: "local-user", lane: "interactive" } as unknown as Op;
    const wordsFirst = {
      kind: "nudge" as const, next: "carry-on" as const, reason: WORDS_FIRST_WITHHELD, firedBy: KEEP_USER_POSTED,
      message: "Those tool calls were not run", skipToolDispatch: true,
    };

    it("its calls are told plainly that they were not run", async () => {
      const r = await decideTurnOutcome({ ...skipped(wordsFirst), op: iop });
      expect(r.allMessages.slice(1).map(m => (m.content as { result: string }).result))
        .toEqual([WORDS_FIRST_WITHHELD_TEXT, WORDS_FIRST_WITHHELD_TEXT]);
    });

    it("is not told it ended after thinking with no tool call, twice over or once", async () => {
      for (let n = 0; n < 3; n++) {
        const r = await decideTurnOutcome({ ...skipped(wordsFirst), op: iop, hasReasoning: true, modelWantsToContinue: true });
        expect(r.terminalReason, `step ${n}`).toBeNull();
        expect(r.allMessages.filter(m => m.role === "assistant")).toHaveLength(1);
      }
      expect(appendNudgeAsUserMessage).not.toHaveBeenCalled();
    });

    it("is not an empty turn either: two in a row never end the chat with \"I appear to be blocked\"", async () => {
      for (let n = 0; n < 3; n++) {
        const r = await decideTurnOutcome({ ...skipped(wordsFirst), op: iop, modelWantsToContinue: true });
        expect(r.terminalReason, `step ${n}`).toBeNull();
      }
      // The counter never engaged: a genuinely empty turn after them is the first.
      const blank = await decideTurnOutcome(input({ op: iop, finalized: [], toolMessages: [], toolSummary: [], toolCalls: [], assistantText: "" }));
      expect(blank.terminalReason).toBeNull();
    });

    it("does not end the turn on the few words it carried, nor read them as an announcement", async () => {
      // "Let me try." is under the guard's twelve characters, so its calls were
      // held back; as a tool-less reply it would be a finished answer, or a
      // promise with "no tool call".
      const row = { ...twoCallRow, content: { ...twoCallRow.content, text: "Let me try." } };
      const r = await decideTurnOutcome({ ...skipped(wordsFirst), op: iop, finalized: [row], assistantText: "Let me try.", modelWantsToContinue: true });
      expect(r.terminalReason).toBeNull();
      expect(appendNudgeAsUserMessage).not.toHaveBeenCalled();
    });

    it("a note that held nothing back changes no reading: a thinking-only step under it is still nudged", async () => {
      const note = { kind: "nudge" as const, next: "carry-on" as const, reason: KEEP_USER_POSTED, firedBy: KEEP_USER_POSTED, message: "tell them" };
      const r = await decideTurnOutcome(input({
        op: iop, middlewareDirective: note, finalized: [], toolMessages: [], toolSummary: [], toolCalls: [],
        assistantText: "", hasReasoning: true, modelSignaledDone: true,
      }));
      expect(r.terminalReason).toBeNull();
      expect(appendNudgeAsUserMessage).toHaveBeenCalledWith(iop.id, 1, REASONING_ONLY_NUDGE, expect.anything());
    });
  });

  it("(b) every call answered → nothing synthesized; the commit list is byte-identical to before", async () => {
    const answered = {
      messageId: "am2",
      role: "assistant" as const,
      content: {
        text: "Working tree is clean.",
        toolCalls: [{ id: "tc1", name: "bash", arguments: '{"command":"git status"}' }],
      },
    };
    const realRow: CommitTurnMessage = {
      messageId: "tr1",
      role: "tool_result",
      content: { toolCallId: "tc1", result: "[ok]\nnothing to commit, working tree clean\n", status: "ok" },
    };
    const r = await decideTurnOutcome(input({ finalized: [answered], toolMessages: [realRow] }));
    expect(JSON.stringify(r.allMessages)).toBe(JSON.stringify([answered, realRow]));
    expect(r.allMessages[1]).toBe(realRow);
    expect(log.info.mock.calls.map(c => String(c[0])).join("\n")).not.toContain("synthesized tool_result");
  });

});

describe("decideTurnOutcome — a reply the output limit cut off", () => {
  // The Terminal-Bench shape (2026-10-18): a thinking model wrote ~37k tokens
  // of analysis, hit the limit (stop "length") with no tool call, and the
  // adapter's shape inference called it "done". The op ended as a success.
  const runaway = "Let me analyze this task carefully. " + "x".repeat(60_000);
  const cutOffTurn = (over: Partial<DecideOutcomeInput> = {}) => input({
    finalized: [{ messageId: "am1", role: "assistant", content: { text: runaway } }],
    toolMessages: [], toolSummary: [], toolCalls: [],
    assistantText: runaway, adapterTerminalReason: "done", providerStop: "length",
    modelWantsToContinue: true, ...over,
  });

  beforeEach(() => { vi.clearAllMocks(); _resetMiddlewareStates(); });

  it("re-opens the turn, nudges the model to act, and keeps only the draft's tail", async () => {
    const r = await decideTurnOutcome(cutOffTurn());
    expect(r.terminalReason).toBeNull();
    expect(vi.mocked(appendNudgeAsUserMessage)).toHaveBeenCalledWith("op-test", 1, CUT_OFF_NUDGE, expect.anything());
    const text = String((r.allMessages[0].content as { text: string }).text);
    expect(text.length).toBeLessThan(CUT_OFF_KEPT_CHARS + 200);
    expect(text).toContain("cut off at the output limit");
  });

  it("ends with an honest terminal once the re-drives are spent, not a silent done", async () => {
    for (let i = 0; i < CUT_OFF_REDRIVE_LIMIT; i++) {
      expect((await decideTurnOutcome(cutOffTurn({ turnIdx: i }))).terminalReason).toBeNull();
    }
    const r = await decideTurnOutcome(cutOffTurn({ turnIdx: CUT_OFF_REDRIVE_LIMIT }));
    expect(r.terminalReason).toBe("done");
    expect(r.allMessages.some(m => m.role === "assistant" && (m.content as { text?: string }).text === CUT_OFF_TERMINAL)).toBe(true);
    // The draft is trimmed on the last turn too: nothing commits it in full.
    expect(String((r.allMessages[0].content as { text: string }).text).length).toBeLessThan(CUT_OFF_KEPT_CHARS + 200);
  });

  it("trims and re-drives even when the op's nudge budget refuses the nudge", async () => {
    vi.mocked(appendNudgeAsUserMessage).mockReturnValue(false);
    try {
      const r = await decideTurnOutcome(cutOffTurn());
      expect(r.terminalReason).toBeNull();
      expect(String((r.allMessages[0].content as { text: string }).text).length).toBeLessThan(CUT_OFF_KEPT_CHARS + 200);
    } finally {
      vi.mocked(appendNudgeAsUserMessage).mockReturnValue(true);
    }
  });

  it("leaves a finished reply alone", async () => {
    const r = await decideTurnOutcome(cutOffTurn({ providerStop: "stop", modelSignaledDone: true, modelWantsToContinue: false }));
    expect(r.terminalReason).toBe("done");
    expect(vi.mocked(appendNudgeAsUserMessage)).not.toHaveBeenCalledWith("op-test", 1, CUT_OFF_NUDGE, expect.anything());
  });

  // cobol-modernization (2026-10-31): Ollama aborted a looping reply, the op
  // ended with two minutes left. A degenerate reply is the same kind of turn
  // as a cut-off one; the loop itself never goes into history.
  it("re-opens a turn whose reply degenerated, with its own nudge, and keeps a marker in place of the loop", async () => {
    const loop = "the same sentence again and again. ".repeat(200);
    const r = await decideTurnOutcome(cutOffTurn({
      finalized: [{ messageId: "am1", role: "assistant", content: { text: loop } }],
      assistantText: loop, providerStop: DEGENERATE_STOP,
    }));
    expect(r.terminalReason).toBeNull();
    expect(vi.mocked(appendNudgeAsUserMessage)).toHaveBeenCalledWith("op-test", 1, DEGENERATE_NUDGE, expect.anything());
    expect((r.allMessages[0].content as { text: string }).text).toBe(DEGENERATE_KEPT);
  });

  it("a degenerate reply with nothing in it (the runtime aborted mid-thought) is re-opened too, and ends honestly once spent", async () => {
    const thoughtOnly = (turnIdx: number) => cutOffTurn({
      turnIdx, finalized: [], assistantText: "", hasReasoning: true, providerStop: DEGENERATE_STOP,
    });
    for (let i = 0; i < CUT_OFF_REDRIVE_LIMIT; i++) expect((await decideTurnOutcome(thoughtOnly(i))).terminalReason).toBeNull();
    const r = await decideTurnOutcome(thoughtOnly(CUT_OFF_REDRIVE_LIMIT));
    expect(r.terminalReason).toBe("done");
    expect(r.allMessages.some(m => m.role === "assistant" && (m.content as { text?: string }).text === DEGENERATE_TERMINAL)).toBe(true);
  });
});

describe("decideTurnOutcome — a tool call the runtime could not parse", () => {
  // Terminal-Bench 2.0 (2026-10-23): Ollama failed a Qwen response on its
  // tool-call XML and the op ended on the transport error one step from the
  // answer (mteb-leaderboard). Nothing ran, so the turn is re-driven.
  const parseFailed = (over: Partial<DecideOutcomeInput> = {}) => input({
    finalized: [], toolMessages: [], toolSummary: [], toolCalls: [], assistantText: "",
    hasReasoning: true, adapterTerminalReason: undefined,
    adapterError: { code: "transport_error", message: "XML syntax error on line 4: element <function> closed by </parameter>" },
    ...over,
  });

  beforeEach(() => { vi.clearAllMocks(); _resetMiddlewareStates(); });

  it("re-opens the turn with a nudge instead of ending the op on the error", async () => {
    const r = await decideTurnOutcome(parseFailed());
    expect(r.terminalReason).toBeNull();
    expect(vi.mocked(appendNudgeAsUserMessage)).toHaveBeenCalledWith(
      "op-test", 1, expect.stringMatching(/could not be parsed/), expect.objectContaining({ name: "malformed-tool-call" }));
  });

  it("ends on the error once the re-drives are spent", async () => {
    for (let i = 0; i < MALFORMED_TOOL_CALL_REDRIVE_LIMIT; i++) {
      expect((await decideTurnOutcome(parseFailed({ turnIdx: i }))).terminalReason).toBeNull();
    }
    expect((await decideTurnOutcome(parseFailed({ turnIdx: MALFORMED_TOOL_CALL_REDRIVE_LIMIT }))).terminalReason).toBe("error");
  });

  it("still ends on any other transport error", async () => {
    const r = await decideTurnOutcome(parseFailed({ adapterError: { code: "transport_error", message: "socket hang up" } }));
    expect(r.terminalReason).toBe("error");
  });
});

// ── wrap_up with an `ask` is a question too (its row's asksUser), so the turn
//    ends on it. The live failure (2026-11-08): the agent wrapped up with
//    "Have you uploaded the key?" and a button, wrote a closing line, the
//    open-steps nudge pushed it on, and it created the key it had just told the
//    user it would leave to them. ───────────────────────────────────────────
describe("decideTurnOutcome — a wrap_up that asked ends the turn on the question", () => {
  beforeEach(() => vi.clearAllMocks());

  const ASK = "Have you created the key and uploaded it to Expo?";
  const wrapCall = (args: Record<string, unknown>): ToolCall => ({ toolCallId: "wrap1", tool: "wrap_up", args });
  const wrapResult: CommitTurnMessage = {
    messageId: "tr-wrap1", role: "tool", content: { toolCallId: "wrap1", text: "[ok]\nShown to the user as the turn's recap." },
  } as unknown as CommitTurnMessage;
  const wrapSummary = (resultStatus = "ok") =>
    [{ tool: "wrap_up", toolCallId: "wrap1", resultStatus }] as unknown as ToolCallSummary[];
  const NARRATION = "Only the Expo upload is left, and it needs you.";
  const wrapped = (args: Record<string, unknown>, over: Partial<DecideOutcomeInput> = {}) =>
    input({
      toolCalls: [wrapCall(args)],
      toolMessages: [wrapResult],
      toolSummary: wrapSummary(),
      finalized: [{ messageId: "am1", role: "assistant", content: { text: NARRATION } }],
      assistantText: NARRATION,
      modelSignaledDone: false,
      modelWantsToContinue: true,
      ...over,
    });
  const assistantTexts = (r: { allMessages: CommitTurnMessage[] }) =>
    r.allMessages.filter((m) => m.role === "assistant").map((m) => (m.content as { text?: string })?.text ?? "");

  it("terminates on an ask with buttons even though the provider said tool_use", async () => {
    const r = await decideTurnOutcome(wrapped({ recap: "The key is yours to create.", ask: ASK, actions: ["Done"] }));
    expect(r.terminalReason).toBe("done");
  });

  it("does not repeat the ask in the reply: the recap box draws it", async () => {
    const r = await decideTurnOutcome(wrapped({ recap: "The key is yours to create.", ask: ASK }));
    expect(r.terminalReason).toBe("done");
    expect(assistantTexts(r)).toEqual([NARRATION]);
    expect(publishStreamChunk).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ delta: expect.stringContaining(ASK) }));
  });

  it("a recap with no ask is not a question, but still closes the turn (its gates run: see the closing-step block)", async () => {
    const r = await decideTurnOutcome(wrapped({ recap: "The key is created and uploaded." }));
    expect(r.terminalReason).toBe("done");
  });

  it("an ask whose call did not reach the user never terminates", async () => {
    const r = await decideTurnOutcome(wrapped({ recap: "Recap.", ask: ASK }, { toolSummary: wrapSummary("blocked") }));
    expect(r.terminalReason).toBeNull();
  });
});
