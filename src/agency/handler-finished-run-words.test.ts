// A message or redirect put to a finished run is read by nothing: its loop has
// stopped. Both used to report success anyway, and the system prompt carried a
// paragraph warning the model about it. They now fail, naming what to do next.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Handler } from "./handler.js";
import { createHandlerTools } from "./handler-tools.js";
import { hasInjects, _resetInjectQueues } from "../agent-loop/inject-queue.js";

vi.mock("../agents/run-trace.js", () => ({ appendTraceEvent: vi.fn() }));

const FIVE_MIN = 5 * 60 * 1000;

function tool(name: string) {
  const t = createHandlerTools().find((d) => d.name === name);
  if (!t) throw new Error(`no ${name}`);
  return t;
}

describe("words put to a finished run", () => {
  beforeEach(() => { vi.useFakeTimers(); Handler.resetInstance(); _resetInjectQueues(); });
  afterEach(() => { Handler.resetInstance(); _resetInjectQueues(); vi.useRealTimers(); });

  it("a running run still takes a message and a redirect", () => {
    const h = Handler.getInstance();
    const { agentId } = h.attachExternalRun({ name: "w", role: "worker", task: "t" });
    h.messageAgent(agentId, "also check the docs", null);
    h.redirectAgent(agentId, "focus on staging", null);
    expect(hasInjects(`agent-${agentId}`)).toBe(true);
  });

  for (const [label, finish] of [
    ["succeeded", { result: "done", success: true }],
    ["failed", { result: "boom", success: false }],
  ] as const) {
    it(`a ${label} run refuses a message and a redirect, and queues nothing`, () => {
      const h = Handler.getInstance();
      const { agentId } = h.attachExternalRun({ name: "w", role: "worker", task: "t" });
      h.finalizeExternalRun(agentId, finish);
      expect(() => h.messageAgent(agentId, "more", null)).toThrow(`has finished (${label})`);
      expect(() => h.redirectAgent(agentId, "pivot", null)).toThrow(/agent_spawn a fresh worker/);
      expect(hasInjects(`agent-${agentId}`)).toBe(false);
    });
  }

  it("a run retired past the live-map GC says it finished, not that it is unknown", () => {
    const h = Handler.getInstance();
    const { agentId } = h.attachExternalRun({ name: "w", role: "worker", task: "t" });
    h.finalizeExternalRun(agentId, { result: "done", success: true });
    vi.advanceTimersByTime(FIVE_MIN + 1);
    expect(() => h.messageAgent(agentId, "more", null)).toThrow("has finished (succeeded)");
  });

  it("an id that never existed is still not found", () => {
    expect(() => Handler.getInstance().messageAgent("field-agent-nope", "hi", null)).toThrow("not found");
  });

  it("agent_message and agent_redirect return an error the model can act on", async () => {
    const h = Handler.getInstance();
    const { agentId } = h.attachExternalRun({ name: "w", role: "worker", task: "t" });
    h.finalizeExternalRun(agentId, { result: "done", success: true });
    const sent = await tool("agent_message").execute({ agent_id: agentId, message: "more" });
    expect(sent.isError).toBe(true);
    expect(sent.content).toContain("Read what it found with agent_output");
    expect(sent.content).not.toContain("Error: ");
    const redirected = await tool("agent_redirect").execute({ agent_id: agentId, instruction: "pivot" });
    expect(redirected.isError).toBe(true);
    expect(redirected.content).toContain("has finished");
  });
});
