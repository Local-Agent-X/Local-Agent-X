/**
 * The chat's step list and recap: update_plan writes the session's steps to the
 * task store, every task tool's result carries them as metadata.plan (what the
 * desktop and the phone draw under the reply), and wrap_up's recap rides
 * metadata.wrapUp and closes the step in progress.
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, existsSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Op } from "../ops/types.js";
import { NOTE_IS_NOT_THEIR_YES } from "../harness-text.js";

// task-tools computes its TASKS_PATH from getLaxDir() at module load.
const DATA_DIR = mkdtempSync(join(tmpdir(), "step-list-"));
process.env.LAX_DATA_DIR = DATA_DIR;
const TASKS_FILE = join(DATA_DIR, "tasks.json");

const { taskTools, getOpenTasksForSession } = await import("./task-tools.js");
const { wrapUpTool, wrapUpOf, RECAP_MAX_CHARS } = await import("./wrap-up.js");
const { isLedgerTool } = await import("../committing-tool-check.js");
const { setSessionWorkRoot, clearSessionWorkRoot } = await import("../workspace/paths.js");
const { writeOp } = await import("../ops/op-store.js");
const { OP_TYPE } = await import("../ops/op-types.js");
const { trackOpForSession, releaseOpFromSession } = await import("../ops/session-bridge.js");
const { setOpLedger, clearOpLedger } = await import("../canonical-loop/public/plan-ledger.js");

function baseOp(id: string, type: string): Op {
  return {
    id,
    type,
    task: id,
    contextPack: {
      task: { description: id, successCriteria: [], constraints: [], notWhatToRedo: [] },
      context: { recentTurns: [], referencedFiles: [], memoryHits: [], agentsRules: "" },
      capabilities: {},
      budget: { maxIterations: 2, maxTokens: 0, maxWallTimeMs: 0, maxSelfEditCalls: 0 },
      routing: { lane: "interactive" },
      secrets: { allowed: [] },
    },
    lane: "interactive",
    retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [0] },
    ownerId: "local-user",
    visibility: "private",
    status: "pending",
    createdAt: new Date().toISOString(),
    attemptCount: 0,
  };
}
const tool = (n: string) => taskTools.find((t) => t.name === n)!;
const plan = tool("update_plan");

beforeEach(() => { try { if (existsSync(TASKS_FILE)) unlinkSync(TASKS_FILE); } catch { /* ignore */ } });
afterAll(() => { try { rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* win locks */ } });

const items = [
  { content: "Read the code", status: "in_progress" },
  { content: "Make the change", status: "pending" },
  { content: "Run the tests", status: "pending" },
];

describe("update_plan", () => {
  it("sets the whole list and returns it as the plan the chat draws", async () => {
    const r = await plan.execute({ items, _sessionId: "chat-1" });
    expect(r.isError).toBeFalsy();
    expect(r.metadata?.plan).toEqual([
      { text: "Read the code", status: "in_progress" },
      { text: "Make the change", status: "pending" },
      { text: "Run the tests", status: "pending" },
    ]);
    expect(r.content).toBe("Steps: 0 of 3 done; now: Read the code.");
  });

  it("advance completes the current step and starts the next", async () => {
    await plan.execute({ items, _sessionId: "chat-1" });
    const r = await plan.execute({ advance: true, _sessionId: "chat-1" });
    expect((r.metadata?.plan as Array<{ status: string }>).map((s) => s.status)).toEqual(["completed", "in_progress", "pending"]);
  });

  it("a new list replaces only this session's steps", async () => {
    await plan.execute({ items, _sessionId: "chat-1" });
    await plan.execute({ items, _sessionId: "chat-2" });
    await plan.execute({ items: [{ content: "Something else", status: "in_progress" }], _sessionId: "chat-1" });
    expect(getOpenTasksForSession("chat-1").map((t) => t.description)).toEqual(["Something else"]);
    expect(getOpenTasksForSession("chat-2")).toHaveLength(3);
  });

  it("refuses without a session, an empty list, or neither items nor advance", async () => {
    expect((await plan.execute({ items })).isError).toBe(true);
    expect((await plan.execute({ items: [], _sessionId: "chat-1" })).isError).toBe(true);
    expect((await plan.execute({ _sessionId: "chat-1" })).isError).toBe(true);
    expect((await plan.execute({ items: [{ content: "x", status: "maybe" }], _sessionId: "chat-1" })).isError).toBe(true);
  });

});

describe("wrap_up", () => {
  it("carries the recap, and buttons only with a question", () => {
    expect(wrapUpOf({ recap: "Done.", actions: ["Yes"] })).toEqual({ recap: "Done." });
    expect(wrapUpOf({ recap: "Done.", ask: "Push it?", actions: ["Yes, push", "Not now"] }))
      .toEqual({ recap: "Done.", ask: "Push it?", actions: ["Yes, push", "Not now"] });
    expect(wrapUpOf({ recap: "  " })).toBeNull();
  });

  // Shop Helper, 2026-11-28: a 2,841-character plan recap was cut at 1,500,
  // mid-row, and the agent was told it had been shown.
  it("shows a recap whole, and refuses one too long to show whole instead of cutting it", async () => {
    const fits = "x".repeat(RECAP_MAX_CHARS);
    expect((await wrapUpTool.execute({ recap: fits, _sessionId: "chat-long" })).metadata?.wrapUp).toEqual({ recap: fits });
    const r = await wrapUpTool.execute({ recap: `${fits}y`, _sessionId: "chat-long" });
    expect(r.isError).toBe(true);
    expect(r.content).toContain("`open`");
    expect(r.metadata?.wrapUp).toBeUndefined();
  });

  it("names the document to open beside the chat, relative to the chat's folder", async () => {
    const folder = mkdtempSync(join(tmpdir(), "wrap-open-"));
    mkdirSync(join(folder, "spec"));
    writeFileSync(join(folder, "spec", "plan.md"), "# Plan");
    setSessionWorkRoot("chat-doc", folder);
    try {
      const shown = await wrapUpTool.execute({ recap: "The plan is ready.", ask: "Approve it?", open: join(folder, "spec", "plan.md"), _sessionId: "chat-doc" });
      expect(shown.metadata?.wrapUp).toEqual({ recap: "The plan is ready.", ask: "Approve it?", open: "spec/plan.md" });
      expect((await wrapUpTool.execute({ recap: "Ready.", open: "spec/plan.md", _sessionId: "chat-doc" })).metadata?.wrapUp).toMatchObject({ open: "spec/plan.md" });
      for (const open of ["spec/missing.md", "../outside.md", "spec/plan.txt"]) {
        expect((await wrapUpTool.execute({ recap: "Ready.", open, _sessionId: "chat-doc" })).isError).toBe(true);
      }
      expect((await wrapUpTool.execute({ recap: "Ready.", open: "spec/plan.md", _sessionId: "chat-no-folder" })).isError).toBe(true);
    } finally {
      clearSessionWorkRoot("chat-doc");
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("closes the step in progress and leaves a pending one open for the open-steps gate", async () => {
    await plan.execute({ items, _sessionId: "chat-4" });
    const r = await wrapUpTool.execute({ recap: "Read it.", _sessionId: "chat-4" });
    expect(r.metadata?.wrapUp).toEqual({ recap: "Read it." });
    expect((r.metadata?.plan as Array<{ status: string }>).map((s) => s.status)).toEqual(["completed", "pending", "pending"]);
    expect(getOpenTasksForSession("chat-4")).toHaveLength(2);
  });

  it("refuses without a recap", async () => {
    expect((await wrapUpTool.execute({ _sessionId: "chat-4" })).isError).toBe(true);
  });

  it("opens the plan this request wrote when the close asks the owner and names no document", async () => {
    // habit-tracker, 2026-12-15: the build asked "Approve the scenarios and
    // plan?" with no `open`, and the owner had nowhere to read the plan.
    const folder = mkdtempSync(join(tmpdir(), "wrap-put-up-"));
    mkdirSync(join(folder, "spec"));
    const opId = "op_chat_turn_put_up";
    writeOp({ ...baseOp(opId, OP_TYPE.chatTurn), sessionId: "chat-put-up", status: "running", createdAt: new Date(Date.now() - 60_000).toISOString() });
    setSessionWorkRoot("chat-put-up", folder);
    const t = { _sessionId: "chat-put-up", _operationId: opId };
    try {
      writeFileSync(join(folder, "spec", "product.md"), "# Product");
      writeFileSync(join(folder, "spec", "plan.md"), "# Plan");
      const asked = await wrapUpTool.execute({ recap: "The plan is written.", ask: "Approve it?", actions: ["Approve"], ...t });
      expect(asked.metadata?.wrapUp).toMatchObject({ open: "spec/plan.md" });
      const told = await wrapUpTool.execute({ recap: "The plan is written.", ask: "Approve it?", open: "spec/product.md", ...t });
      expect(told.metadata?.wrapUp).toMatchObject({ open: "spec/product.md" });
      const old = new Date(Date.now() - 3_600_000);
      for (const doc of ["plan.md", "product.md"]) utimesSync(join(folder, "spec", doc), old, old);
      const stale = await wrapUpTool.execute({ recap: "Nothing new.", ask: "Start the build?", ...t });
      expect(stale.metadata?.wrapUp).not.toHaveProperty("open");
    } finally {
      clearSessionWorkRoot("chat-put-up");
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

// A turn that ends by calling wrap_up never reaches the open-steps gate (it
// reads a turn that ends in prose), so the close itself holds the request to
// its own plan (Label Check Sol, 2026-11-26).
describe("wrap_up on a plan with steps not started", () => {
  const statuses = (r: { metadata?: Record<string, unknown> }) => (r.metadata?.plan as Array<{ status: string }>).map((s) => s.status);
  let n = 0;
  /** A chat turn's op, begun `agoMs` ago, and the session it runs in. */
  function turn(agoMs = 60_000): { _sessionId: string; _operationId: string } {
    const id = `op_chat_turn_wrapup_${++n}`;
    const sessionId = `chat-wrap-${n}`;
    writeOp({ ...baseOp(id, OP_TYPE.chatTurn), sessionId, status: "running", createdAt: new Date(Date.now() - agoMs).toISOString() });
    return { _sessionId: sessionId, _operationId: id };
  }

  it("refuses the close once, naming the steps, and leaves the list as it was", async () => {
    const t = turn();
    await plan.execute({ items, ...t });
    const r = await wrapUpTool.execute({ recap: "Read it.", ...t });
    expect(r.isError).toBe(true);
    expect(r.content).toContain("1. Make the change\n2. Run the tests");
    expect(r.content).toContain(NOTE_IS_NOT_THEIR_YES);
    expect(r.metadata?.wrapUp).toBeUndefined();
    expect(getOpenTasksForSession(t._sessionId)).toHaveLength(3);
  });

  it("closes on the second call: the agent has said what stops it", async () => {
    const t = turn();
    await plan.execute({ items, ...t });
    await wrapUpTool.execute({ recap: "Read it.", ...t });
    const again = await wrapUpTool.execute({ recap: "Read it. The change needs your database password.", ...t });
    expect(again.isError).toBeFalsy();
    expect(statuses(again)).toEqual(["completed", "pending", "pending"]);
  });

  it("refuses again after progress, about the steps that are left", async () => {
    const t = turn();
    await plan.execute({ items, ...t });
    await wrapUpTool.execute({ recap: "Read it.", ...t });
    await plan.execute({ advance: true, ...t });
    const r = await wrapUpTool.execute({ recap: "Changed it.", ...t });
    expect(r.isError).toBe(true);
    expect(r.content).toContain("1 step of your plan has not been started");
    expect(r.content).toContain("1. Run the tests");
  });

  // Gmail invoice audit, 2026-12-31: two batches done, the rest of the mailbox
  // rewritten as one "failed" step nobody had started, and the turn closed.
  describe("with the rest marked failed instead of left open", () => {
    const setAside = [{ content: "Label the first batch", status: "completed" }, { content: "Label the other 640 emails", status: "failed" }];

    it("refuses the close once, naming the step; the next call closes, even with the plan sent again", async () => {
      const t = turn();
      await plan.execute({ items: setAside, ...t });
      const r = await wrapUpTool.execute({ recap: "Labeled 38.", ...t });
      expect(r.isError).toBe(true);
      expect(r.content).toContain("1. Label the other 640 emails");
      expect(r.content).toContain("Failed means you tried the step");
      expect(r.content).not.toContain("Label the first batch");
      await plan.execute({ items: setAside, ...t });
      const again = await wrapUpTool.execute({ recap: "Labeled 38. Gmail refused the rest: quota.", ...t });
      expect(again.isError).toBeFalsy();
      expect(statuses(again)).toEqual(["completed", "failed"]);
    });

    it("never follows another refusal, which promised the next call closes", async () => {
      const t = turn();
      await plan.execute({ items, ...t });
      expect((await wrapUpTool.execute({ recap: "Read it.", ...t })).isError).toBe(true);
      await plan.execute({ items: setAside, ...t });
      expect((await wrapUpTool.execute({ recap: "Labeled 38.", ...t })).isError).toBeFalsy();
    });

    it("lets a question through, and a step an earlier request marked", async () => {
      const t = turn();
      await plan.execute({ items: setAside, ...t });
      expect((await wrapUpTool.execute({ recap: "Labeled 38.", ask: "Which year next?", actions: ["2025"], ...t })).isError).toBeFalsy();
      await new Promise((r) => setTimeout(r, 5));
      const later = "op_chat_turn_wrapup_failed_later";
      writeOp({ ...baseOp(later, OP_TYPE.chatTurn), sessionId: t._sessionId, status: "running", createdAt: new Date().toISOString() });
      expect((await wrapUpTool.execute({ recap: "It is 3pm.", _sessionId: t._sessionId, _operationId: later })).isError).toBeFalsy();
    });
  });

  it("closes a turn that ends on a question: the steps wait for the answer", async () => {
    const t = turn();
    await plan.execute({ items, ...t });
    const r = await wrapUpTool.execute({ recap: "Read it.", ask: "Change it now?", actions: ["Yes"], ...t });
    expect(r.isError).toBeFalsy();
    expect(statuses(r)).toEqual(["completed", "pending", "pending"]);
  });

  it("closes when the last step is the one in progress", async () => {
    const t = turn();
    await plan.execute({ items: [{ content: "Read the code", status: "completed" }, { content: "Run the tests", status: "in_progress" }], ...t });
    const r = await wrapUpTool.execute({ recap: "All green.", ...t });
    expect(r.isError).toBeFalsy();
    expect(statuses(r)).toEqual(["completed", "completed"]);
  });

  it("does not hold a request to steps an earlier one left open", async () => {
    const earlier = turn();
    await plan.execute({ items, ...earlier });
    await new Promise((r) => setTimeout(r, 5));
    const later = "op_chat_turn_wrapup_later";
    writeOp({ ...baseOp(later, OP_TYPE.chatTurn), sessionId: earlier._sessionId, status: "running", createdAt: new Date().toISOString() });
    const r = await wrapUpTool.execute({ recap: "It is 3pm.", _sessionId: earlier._sessionId, _operationId: later });
    expect(r.isError).toBeFalsy();
  });

  // Label Check Sol, 2026-11-26: a turn that installed the app ended with the
  // list an earlier turn had left, its install step marked failed, drawn under
  // the reply that said the install worked.
  it("does not draw a list an earlier request left, or change it", async () => {
    const earlier = turn();
    await plan.execute({ items: [{ content: "Verify the phone", status: "completed" }, { content: "Install the APK", status: "failed" }, { content: "Test it", status: "in_progress" }], ...earlier });
    await new Promise((r) => setTimeout(r, 5));
    const later = "op_chat_turn_wrapup_later_list";
    writeOp({ ...baseOp(later, OP_TYPE.chatTurn), sessionId: earlier._sessionId, status: "running", createdAt: new Date().toISOString() });
    const r = await wrapUpTool.execute({ recap: "Installed and running.", _sessionId: earlier._sessionId, _operationId: later });
    expect(r.isError).toBeFalsy();
    expect(r.metadata?.plan).toBeUndefined();
    // Its step in progress is left as it was, not ticked by an unrelated close.
    expect(getOpenTasksForSession(earlier._sessionId)).toHaveLength(1);

    // A list this request did touch is drawn as before.
    await plan.execute({ items: [{ content: "Install the APK", status: "in_progress" }], _sessionId: earlier._sessionId, _operationId: later });
    const drawn = await wrapUpTool.execute({ recap: "Installed.", _sessionId: earlier._sessionId, _operationId: later });
    expect(statuses(drawn)).toEqual(["completed"]);
  });

  it("does not push a request the user told to change nothing", async () => {
    const t = turn();
    setOpLedger(t._operationId, { prohibitions: ["workspace-write"], obligations: [], phrases: ["don't change anything"] });
    await plan.execute({ items, ...t });
    expect((await wrapUpTool.execute({ recap: "Read it.", ...t })).isError).toBeFalsy();
    clearOpLedger(t._operationId);
  });

  describe("with background work this chat started still running", () => {
    function handOff(t: { _sessionId: string }, status: "running" | "completed"): string {
      const id = `op_install_${++n}`;
      writeOp({ ...baseOp(id, "android_preview_verify"), sessionId: t._sessionId, status, createdAt: new Date().toISOString() });
      trackOpForSession(id, t._sessionId);
      return id;
    }

    it("closes without a push, and the step that was handed off stays in progress", async () => {
      const t = turn();
      await plan.execute({ items, ...t });
      const worker = handOff(t, "running");
      const r = await wrapUpTool.execute({ recap: "A worker is on it.", ...t });
      expect(r.isError).toBeFalsy();
      expect(statuses(r)).toEqual(["in_progress", "pending", "pending"]);
      releaseOpFromSession(worker);
    });

    it("ticks a step the chat started itself after the hand-off", async () => {
      const t = turn();
      await plan.execute({ items, ...t });
      const worker = handOff(t, "running");
      await new Promise((r) => setTimeout(r, 5));
      await plan.execute({ advance: true, ...t });
      const r = await wrapUpTool.execute({ recap: "Changed it; the worker is still testing.", ...t });
      expect(statuses(r)).toEqual(["completed", "completed", "pending"]);
      releaseOpFromSession(worker);
    });

    it("work that has ended is not waited for", async () => {
      const t = turn();
      await plan.execute({ items, ...t });
      const worker = handOff(t, "completed");
      expect((await wrapUpTool.execute({ recap: "Read it.", ...t })).isError).toBe(true);
      releaseOpFromSession(worker);
    });
  });
});

describe("isLedgerTool: the agent's own step list, read from the row's tasks tag", () => {
  it("counts the task tools, update_plan and wrap_up, and no unregistered task_* name", () => {
    for (const name of ["task_list", "task_get", "update_plan", "wrap_up"]) expect(isLedgerTool(name)).toBe(true);
    // Removed 2026-12-13: update_plan is the step list's one writer.
    for (const name of ["task_create", "task_update"]) expect(isLedgerTool(name)).toBe(false);
    expect(isLedgerTool("task_from_a_plugin")).toBe(false);
    expect(isLedgerTool("edit")).toBe(false);
  });
});

describe("the prompt's step-list guidance", () => {
  // The system prompt carries every task tool's steer (Tool Best Practices).
  // Two writers over one list leave a model using both, and the second
  // replaced what the first made: update_plan is the one writer.
  it("sends a multi-step plan to update_plan alone", async () => {
    const { promptOf } = await import("../tool-registry.js");
    expect(promptOf("update_plan")).toMatch(/several steps/);
    expect(promptOf("task_create")).toBeUndefined();
  });
});

// Label Check Sol, 2026-11-27: a chat closed twice on "the next step is to
// pinpoint why the on-device request failed", with no step list for the
// open-steps refusal to see, and the owner typed "?" to get it going.
describe("wrap_up whose recap names a next step the agent would take", () => {
  let n = 0;
  function turn(): { _sessionId: string; _operationId: string } {
    const id = `op_chat_turn_nextstep_${++n}`;
    const sessionId = `chat-nextstep-${n}`;
    writeOp({ ...baseOp(id, OP_TYPE.chatTurn), sessionId, status: "running", createdAt: new Date().toISOString() });
    return { _sessionId: sessionId, _operationId: id };
  }
  const NAMED = "The scan failed on the phone. The next step is to pinpoint why the on-device request failed.";

  it("is refused once, so the agent takes the step or says what stops it; the second close goes through", async () => {
    const t = turn();
    const first = await wrapUpTool.execute({ recap: NAMED, ...t });
    expect(first.isError).toBe(true);
    expect(first.content).toContain("names a next step in your own words");
    expect(first.content).toContain("It waits on the user");
    expect(first.content).toContain(NOTE_IS_NOT_THEIR_YES);
    const again = await wrapUpTool.execute({ recap: `${NAMED} I can't: it needs the phone, which is unplugged.`, ...t });
    expect(again.isError).toBeFalsy();
  });

  it("is not refused with a question for the user, or when nothing is promised", async () => {
    const asks = turn();
    expect((await wrapUpTool.execute({ recap: NAMED, ask: "Look into it now?", actions: ["Yes"], ...asks })).isError).toBeFalsy();
    const done = turn();
    expect((await wrapUpTool.execute({ recap: "Installed and launched on the Galaxy. Let me know if you see an error.", ...done })).isError).toBeFalsy();
  });
});

// pc-lights, 2026-12-06: GPT closed on "I haven't built the dashboard's
// lighting controls ... still has no verified way to command it", asking
// nothing. Opus, in the same chat, found another route.
describe("wrap_up whose recap says the request is not done and asks nothing", () => {
  let n = 0;
  function turn(): { _sessionId: string; _operationId: string } {
    const id = `op_chat_turn_deadend_${++n}`;
    const sessionId = `chat-deadend-${n}`;
    writeOp({ ...baseOp(id, OP_TYPE.chatTurn), sessionId, status: "running", createdAt: new Date().toISOString() });
    return { _sessionId: sessionId, _operationId: id };
  }
  const STUCK = "I haven't built the dashboard's lighting controls. The dashboard still has no verified way to command the card.";

  it("is refused once, asking for another route or the one question; the second close goes through", async () => {
    const t = turn();
    const first = await wrapUpTool.execute({ recap: STUCK, ...t });
    expect(first.isError).toBe(true);
    expect(first.content).toContain("says the request is not done");
    expect(first.content).toContain("I haven't built the dashboard's lighting controls.");
    const again = await wrapUpTool.execute({ recap: `${STUCK} I tried NVAPI, the vendor SDK and OpenRGB: none reaches this card.`, ...t });
    expect(again.isError).toBeFalsy();
  });

  it("is not refused with a question for the user, or for a finished recap", async () => {
    const asks = turn();
    expect((await wrapUpTool.execute({ recap: STUCK, ask: "Try OpenRGB's protocol for this card?", actions: ["Yes"], ...asks })).isError).toBeFalsy();
    const done = turn();
    expect((await wrapUpTool.execute({ recap: "Apply Color and Turn Off work; tests pass. Not verified on the case fans.", ...done })).isError).toBeFalsy();
  });
});

// Each refusal says the next wrap_up closes the turn. A recap that names a
// step AND says something is not done used to be refused twice in a row.
describe("wrap_up keeps its promise that the next call closes", () => {
  let n = 0;
  function turn(): { _sessionId: string; _operationId: string } {
    const id = `op_chat_turn_promise_${++n}`;
    const sessionId = `chat-promise-${n}`;
    writeOp({ ...baseOp(id, OP_TYPE.chatTurn), sessionId, status: "running", createdAt: new Date().toISOString() });
    return { _sessionId: sessionId, _operationId: id };
  }

  it("never refuses on the recap's words after another refusal in the same request", async () => {
    const t = turn();
    const first = await wrapUpTool.execute({ recap: "Next I'll check the phone logs.", ...t });
    expect(first.isError).toBe(true);
    expect(first.content).toContain("The next wrap_up call closes the turn.");
    const again = await wrapUpTool.execute({ recap: "I haven't built the lighting controls; the card is still blocked.", ...t });
    expect(again.isError).toBeFalsy();
  });
});
