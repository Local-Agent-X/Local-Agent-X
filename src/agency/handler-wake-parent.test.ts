// A chat that spawned workers is woken when the last of them ends, once, with
// all of them in the report. Before, the results waited for the user's next
// message: four workers finished and the chat that promised to review their
// branches sat idle until the user asked what was happening (2026-12-11).
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const { woken, noted } = vi.hoisted(() => ({
  woken: [] as Array<{ sessionId: string; opId: string; status: string; askedByAgent?: boolean }>,
  noted: [] as Array<{ sessionId: string; opId: string }>,
}));
vi.mock("../agents/run-trace.js", () => ({ appendTraceEvent: vi.fn() }));
vi.mock("../ops/op-report-wake.js", () => ({
  wakeChatForEndedOp: (sessionId: string, op: { opId: string; status: string; askedByAgent?: boolean }) => {
    woken.push({ sessionId, opId: op.opId, status: op.status, ...(op.askedByAgent ? { askedByAgent: true } : {}) });
  },
  noteEndedOp: (sessionId: string, op: { opId: string }) => { noted.push({ sessionId, opId: op.opId }); },
}));
vi.mock("./completion-queue.js", () => ({ enqueueCompletion: vi.fn() }));

import { Handler } from "./handler.js";
import { chatHasOtherWorkersRunning } from "./handler-completion.js";
import type { FieldAgent } from "./handler-types.js";

const CHAT = "chat-team";
const settle = () => new Promise((r) => setTimeout(r, 0)).then(() => new Promise((r) => setTimeout(r, 0)));

beforeEach(() => { Handler.resetInstance(); woken.length = 0; noted.length = 0; });
afterEach(() => Handler.resetInstance());

describe("the chat that spawned workers hears when they are done", () => {
  it("holds the wake while a sibling runs, then wakes once when the last one ends", async () => {
    const h = Handler.getInstance();
    const a = h.attachExternalRun({ name: "scoreboard", role: "coder", task: "a", parentSessionId: CHAT }).agentId;
    const b = h.attachExternalRun({ name: "task set", role: "coder", task: "b", parentSessionId: CHAT }).agentId;
    h.finalizeExternalRun(a, { result: "done a", success: true });
    await settle();
    expect(woken).toHaveLength(0);
    expect(noted).toEqual([{ sessionId: CHAT, opId: `agent-${a}` }]);
    h.finalizeExternalRun(b, { result: "b broke", success: false });
    await settle();
    expect(woken).toEqual([{ sessionId: CHAT, opId: `agent-${b}`, status: "failed" }]);
  });

  // The wake decides by it whether a clean finish needs the chat's agent
  // (ops/op-report-wake.ts needsTheAgent).
  it("names a run the chat's own agent started as asked for by the agent, and no other", async () => {
    const h = Handler.getInstance();
    const asked = h.attachExternalRun({ name: "Reviewer", role: "review", task: "read the change", parentSessionId: CHAT, reportsToSpawner: true }).agentId;
    h.finalizeExternalRun(asked, { result: "changes needed", success: true });
    await settle();
    const own = h.attachExternalRun({ name: "Bob", role: "assistant", task: "check the inbox", parentSessionId: CHAT }).agentId;
    h.finalizeExternalRun(own, { result: "done", success: true });
    await settle();
    expect(woken).toEqual([
      { sessionId: CHAT, opId: `agent-${asked}`, status: "completed", askedByAgent: true },
      { sessionId: CHAT, opId: `agent-${own}`, status: "completed" },
    ]);
  });

  it("an orchestrator's worker never wakes the chat and never holds its wake", async () => {
    const h = Handler.getInstance();
    const chunk = h.attachExternalRun({ name: "chunk", role: "coder", task: "c", parentSessionId: CHAT, parentAgentId: "op-build" }).agentId;
    const solo = h.attachExternalRun({ name: "solo", role: "coder", task: "s", parentSessionId: CHAT }).agentId;
    h.finalizeExternalRun(solo, { result: "ok", success: true });
    await settle();
    expect(woken.map((w) => w.opId)).toEqual([`agent-${solo}`]);
    h.finalizeExternalRun(chunk, { result: "ok", success: true });
    await settle();
    expect(woken.map((w) => w.opId)).toEqual([`agent-${solo}`]);
    expect(noted).toHaveLength(0);
  });

  it("the open-steps gate's probe: a chat has workers running until its last one ends", () => {
    const h = Handler.getInstance();
    const a = h.attachExternalRun({ name: "w", role: "coder", task: "a", parentSessionId: CHAT }).agentId;
    h.attachExternalRun({ name: "o", role: "orchestrator", task: "c", parentSessionId: "chat-other" });
    expect(h.hasRunningWorkersFor(CHAT)).toBe(true);
    expect(h.hasRunningWorkersFor("chat-none")).toBe(false);
    h.finalizeExternalRun(a, { result: "done", success: true });
    expect(h.hasRunningWorkersFor(CHAT)).toBe(false);
  });

  it("only runs of the same chat count as siblings", () => {
    const run = (id: string, parentSessionId: string | undefined, status: FieldAgent["status"]) => ({ id, parentSessionId, status }) as FieldAgent;
    const done = run("x", CHAT, "succeeded");
    expect(chatHasOtherWorkersRunning([done, run("y", "other-chat", "working")], done)).toBe(false);
    expect(chatHasOtherWorkersRunning([done, run("y", CHAT, "failed")], done)).toBe(false);
    expect(chatHasOtherWorkersRunning([done, run("y", CHAT, "working")], done)).toBe(true);
    expect(chatHasOtherWorkersRunning([done, run("y", CHAT, "waiting")], run("x", undefined, "succeeded"))).toBe(false);
  });
});
