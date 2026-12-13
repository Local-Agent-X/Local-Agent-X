import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Handler } from "./handler.js";
import type { FieldAgentStatus } from "./handler-types.js";

describe("Handler progress (real tool-call counter)", () => {
  beforeEach(() => Handler.resetInstance());
  afterEach(() => Handler.resetInstance());

  function progressOf(agentId: string): number {
    const status = Handler.getInstance().getAgentStatus(agentId) as FieldAgentStatus;
    return status.progress;
  }

  it("shows a small floor before any tool runs, not a dead 0", () => {
    // Regression: the old heuristic was Math.min(95, output.length * 5), but
    // output[] stays empty for canonical-loop runs, pinning progress at 0 the
    // entire run.
    const h = Handler.getInstance();
    const { agentId } = h.attachExternalRun({ name: "t", role: "coder", task: "do x" });
    expect(progressOf(agentId)).toBe(5);
  });

  it("climbs as tool calls are noted", () => {
    const h = Handler.getInstance();
    const { agentId } = h.attachExternalRun({ name: "t", role: "coder", task: "do x" });
    h.noteAgentActivity(agentId);
    h.noteAgentActivity(agentId);
    expect(progressOf(agentId)).toBe(16); // 2 * 8
  });

  it("caps in-flight progress below 100 so a running agent never reads complete", () => {
    const h = Handler.getInstance();
    const { agentId } = h.attachExternalRun({ name: "t", role: "coder", task: "do x" });
    for (let i = 0; i < 50; i++) h.noteAgentActivity(agentId);
    expect(progressOf(agentId)).toBe(90);
  });

  it("reports 100 only once terminal", () => {
    const h = Handler.getInstance();
    const { agentId } = h.attachExternalRun({ name: "t", role: "coder", task: "do x" });
    h.noteAgentActivity(agentId);
    h.finalizeExternalRun(agentId, { result: "done", success: true });
    expect(progressOf(agentId)).toBe(100);
  });

  // The workers snapshot nests a chunk worker under its orchestrator by this
  // (chat-ws/workers-snapshot.ts); it was passed at spawn and never kept.
  it("keeps the run that started the agent in its status", () => {
    const h = Handler.getInstance();
    const { agentId } = h.attachExternalRun({ name: "t", role: "coder", task: "do x", parentAgentId: "op_orch_1" });
    expect((h.getAgentStatus(agentId) as FieldAgentStatus).parentAgentId).toBe("op_orch_1");
    const { agentId: root } = h.attachExternalRun({ name: "u", role: "coder", task: "do y" });
    expect((h.getAgentStatus(root) as FieldAgentStatus).parentAgentId).toBeUndefined();
  });

  // The phone shows a spawned worker from this line (agentxos workers.ts); it read
  // "Nothing yet" for a whole four-hour run before it existed (2026-12-13).
  it("tells the chat that started it what it is doing, once per change", async () => {
    const { EventBus } = await import("../event-bus.js");
    const heard: unknown[] = [];
    const listen = (d: unknown) => { heard.push(d); };
    EventBus.on("handler:agent-now", listen);
    try {
      const h = Handler.getInstance();
      const { agentId } = h.attachExternalRun({ name: "t", role: "coder", task: "do x", parentSessionId: "chat-1" });
      h.noteAgentModelWork(agentId, undefined);
      h.noteAgentModelWork(agentId, undefined); // a heartbeat: nothing new
      h.noteAgentActivity(agentId, "bash");
      h.noteAgentMerging(agentId);
      const { agentId: headless } = h.attachExternalRun({ name: "u", role: "coder", task: "do y" });
      h.noteAgentActivity(headless, "bash"); // no chat to tell
      expect(heard).toEqual([
        { agentId, sessionId: "chat-1", line: "waiting on its model's reply" },
        { agentId, sessionId: "chat-1", line: "running bash" },
        { agentId, sessionId: "chat-1", line: "checking its work before merging it (tests and review)" },
      ]);
    } finally {
      EventBus.off("handler:agent-now", listen);
    }
  });

  it("noteAgentActivity is a no-op for an unknown agent", () => {
    expect(() => Handler.getInstance().noteAgentActivity("nope")).not.toThrow();
  });
});
