// A run that answers a message sent while it was working, and would end on
// that answer, is told once that the work it was interrupted in is still open.
// Live 2026-12-30: gpt-6.2-sol, two minutes into a website redesign, answered a
// question about a loading screen and the run ended with its plan untouched.
//
// The loop decides this from its own record of the steps, never from the
// message or the reply, so nothing here is specific to a provider: the one
// fact an adapter supplies (the reply was stopped for the message) is pinned
// for every provider in adapters/user-cut-off.providers.test.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpMessageRow, OpTurnRow, ToolCallSummary } from "../types.js";

const turns: OpTurnRow[] = [];
const rows: OpMessageRow[] = [];
vi.mock("../store.js", () => ({
  readOpTurns: vi.fn(() => turns),
  readOpMessages: vi.fn(() => rows),
}));

import { INTERRUPTED_WORK_NOTE, interruptedWorkNote, noteMessageRead, noteStepCutOff, noteReplyEnded } from "./interrupted-work.js";
import { _resetMiddlewareStates } from "../middlewares/state.js";

const OP = { id: "op-interrupted" };
const call = (tool: string, committing: boolean): ToolCallSummary => ({ tool, argsHash: "h", resultStatus: "ok", durationMs: 1, committing });
const step = (turnIdx: number, ...calls: ToolCallSummary[]): void => {
  turns.push({ opId: OP.id, turnIdx, toolCallSummary: calls } as OpTurnRow);
};
const nudgeAt = (turnIdx: number): void => {
  rows.push({ messageId: `nudge-${turnIdx}`, opId: OP.id, turnIdx, seqInTurn: 0, role: "user", content: { text: "note", kind: "nudge" }, createdAt: "" });
};
const NO_STEPS = () => false;
/** The reply under judgment: text, no tool call, nothing run on its step. */
const note = (holdsOpenSteps = NO_STEPS, onThisStep: ToolCallSummary[] = []) => interruptedWorkNote(OP, onThisStep, holdsOpenSteps);

beforeEach(() => {
  turns.length = 0;
  rows.length = 0;
  _resetMiddlewareStates();
});

describe("a reply that would end a run interrupted mid-work", () => {
  it("is sent back when the run had landed work, the message was read mid-run, and nothing changed since", () => {
    step(0, call("edit", true));
    step(1, call("grep", false));
    noteMessageRead(OP.id, 2);
    expect(note()).toBe(INTERRUPTED_WORK_NOTE);
  });

  it("replays the live run: a step stopped for the message, then the answer", () => {
    step(9, call("process_start", true));
    step(14, call("grep", false));
    noteStepCutOff(OP.id, 15);
    step(15);
    noteMessageRead(OP.id, 16);
    expect(note()).toBe(INTERRUPTED_WORK_NOTE);
  });

  it("counts lookups made to answer the message as part of the answer", () => {
    step(0, call("write", true));
    noteMessageRead(OP.id, 1);
    step(1, call("read", false));
    step(2, call("grep", false));
    expect(note()).toBe(INTERRUPTED_WORK_NOTE);
  });

  it("says what happened and leaves both ways open", () => {
    expect(INTERRUPTED_WORK_NOTE).toContain("If the message asked you to stop, wait or change direction, do as it says and end here.");
    expect(INTERRUPTED_WORK_NOTE).toContain("carry on with it now");
  });

  it("is asked once: the first reply after the message settles it", () => {
    step(0, call("edit", true));
    noteMessageRead(OP.id, 1);
    expect(note()).toBe(INTERRUPTED_WORK_NOTE);
    expect(note()).toBeNull();
  });

  it("holds for a run with open steps of its own that has landed nothing yet", () => {
    step(0, call("read", false));
    noteMessageRead(OP.id, 1);
    expect(note(() => true)).toBe(INTERRUPTED_WORK_NOTE);
  });
});

describe("a reply that is left to end the run", () => {
  it("when no message was read mid-run", () => {
    step(0, call("edit", true));
    expect(note()).toBeNull();
  });

  it("when the message was there before anything ran", () => {
    noteMessageRead(OP.id, 0);
    step(0, call("edit", true));
    expect(note()).toBeNull();
  });

  it("when the model had ended its reply on the step before", () => {
    step(0, call("edit", true));
    step(1);
    noteReplyEnded(OP.id, 1);
    noteMessageRead(OP.id, 2);
    expect(note()).toBeNull();
  });

  it("but a reply stopped for the message had not finished, whatever it had written", () => {
    step(0, call("edit", true));
    step(1);
    noteStepCutOff(OP.id, 1);
    noteReplyEnded(OP.id, 1);
    noteMessageRead(OP.id, 2);
    expect(note()).toBe(INTERRUPTED_WORK_NOTE);
  });

  it("when the run went back to work, or took the message as work, after reading it", () => {
    step(0, call("edit", true));
    noteMessageRead(OP.id, 1);
    step(1, call("edit", true));
    expect(note()).toBeNull();
  });

  it("when the reply's own step changed something", () => {
    step(0, call("edit", true));
    noteMessageRead(OP.id, 1);
    expect(note(NO_STEPS, [call("write", true)])).toBeNull();
  });

  it("a write to the agent's own memory is not going back to work", () => {
    step(0, call("edit", true));
    noteMessageRead(OP.id, 1);
    step(1, call("memory_save", true));
    expect(note()).toBe(INTERRUPTED_WORK_NOTE);
  });

  it("when the run was writing an answer: nothing landed before the message, and no steps of its own", () => {
    step(0, call("grep", false));
    noteMessageRead(OP.id, 1);
    step(1, call("read", false));
    expect(note()).toBeNull();
  });

  it("a refused call changed nothing, before the message or after", () => {
    step(0, { ...call("edit", true), resultStatus: "blocked" });
    noteMessageRead(OP.id, 1);
    expect(note()).toBeNull();
  });

  it("when the app has already sent a note since the message (the open-steps push)", () => {
    step(0, call("edit", true));
    noteMessageRead(OP.id, 1);
    nudgeAt(2);
    expect(note()).toBeNull();
  });

  // A note read on the same step as the message answers the step before, not
  // the reply to the message (the diagnostics that follow an edit, say).
  it("a note from before the reply does not count", () => {
    step(0, call("edit", true));
    nudgeAt(1);
    noteMessageRead(OP.id, 1);
    expect(note()).toBe(INTERRUPTED_WORK_NOTE);
  });
});

describe("a second message", () => {
  it("that follows the finished reply to the first leaves the first interruption standing", () => {
    step(0, call("edit", true));
    noteMessageRead(OP.id, 1);
    step(1);
    noteReplyEnded(OP.id, 1);
    noteMessageRead(OP.id, 2);
    expect(note()).toBe(INTERRUPTED_WORK_NOTE);
  });

  it("is judged from where it was read", () => {
    step(0, call("edit", true));
    noteMessageRead(OP.id, 1);
    step(1, call("edit", true));
    noteMessageRead(OP.id, 2);
    expect(note()).toBe(INTERRUPTED_WORK_NOTE);
  });
});
