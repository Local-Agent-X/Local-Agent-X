// An orchestrator told to put every worker on one model asked for it at spawn
// and could not see what the runs were on: agent_status listed each run's whole
// brief and no model (ScanProgress campaign, 2026-12-23).
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Handler, createHandlerTools } from "./handler.js";
import { describeAgentModel } from "./handler-status.js";
import type { FieldAgentStatus } from "./handler-types.js";
import { runNameOfSession } from "./running-workers.js";

vi.mock("../agents/run-trace.js", () => ({ appendTraceEvent: vi.fn() }));

const OPUS = "anthropic/claude-opus-5-6";

async function agentStatus(args: Record<string, unknown> = {}): Promise<string> {
  const tool = createHandlerTools().find((t) => t.name === "agent_status")!;
  return (await tool.execute(args)).content as string;
}

describe("the model a spawned run is on", () => {
  beforeEach(() => Handler.resetInstance());
  afterEach(() => Handler.resetInstance());

  it("is the pin, marked as only asked for, until the run resolves its model", () => {
    const h = Handler.getInstance();
    const { agentId } = h.attachExternalRun({ name: "scout", role: "read-only", task: "look", modelPinned: OPUS });
    const status = h.getAgentStatus(agentId) as FieldAgentStatus;
    expect(status.model).toBeUndefined();
    expect(describeAgentModel(status)).toContain(OPUS);
    expect(describeAgentModel(status)).toContain("asked for");
  });

  it("is what the driver resolved, stated plainly when it is the pin", () => {
    const h = Handler.getInstance();
    const { agentId } = h.attachExternalRun({ name: "scout", role: "read-only", task: "look", modelPinned: OPUS });
    h.noteAgentModel(agentId, OPUS);
    expect(describeAgentModel(h.getAgentStatus(agentId) as FieldAgentStatus)).toBe(OPUS);
  });

  it("says so when the run is on another model than the one it was started for", () => {
    const h = Handler.getInstance();
    const { agentId } = h.attachExternalRun({ name: "scout", role: "read-only", task: "look", modelPinned: OPUS });
    h.noteAgentModel(agentId, "xai/grok-4.3");
    const line = describeAgentModel(h.getAgentStatus(agentId) as FieldAgentStatus);
    expect(line.startsWith("xai/grok-4.3")).toBe(true);
    expect(line).toContain(`NOT the ${OPUS}`);
  });

  it("names the resolved model of a run nobody pinned", () => {
    const h = Handler.getInstance();
    const { agentId } = h.attachExternalRun({ name: "scout", role: "read-only", task: "look" });
    expect(describeAgentModel(h.getAgentStatus(agentId) as FieldAgentStatus)).toContain("not resolved yet");
    h.noteAgentModel(agentId, "anthropic/claude-fable-5-2");
    expect(describeAgentModel(h.getAgentStatus(agentId) as FieldAgentStatus)).toBe("anthropic/claude-fable-5-2");
  });

  it("stays readable after the run has finished", () => {
    const h = Handler.getInstance();
    const { agentId } = h.attachExternalRun({ name: "scout", role: "read-only", task: "look", modelPinned: OPUS });
    h.noteAgentModel(agentId, OPUS);
    h.finalizeExternalRun(agentId, { result: "found nothing", success: true });
    expect((h.getAgentStatus(agentId) as FieldAgentStatus).model).toBe(OPUS);
  });
});

describe("agent_status", () => {
  beforeEach(() => Handler.resetInstance());
  afterEach(() => Handler.resetInstance());

  it("shows one run's model with its whole task", async () => {
    const h = Handler.getInstance();
    const task = `Read-only review. ${"Look at every edge function. ".repeat(40)}`;
    const { agentId } = h.attachExternalRun({ name: "scout", role: "read-only", task, modelPinned: OPUS });
    h.noteAgentModel(agentId, OPUS);
    const out = await agentStatus({ agent_id: agentId });
    expect(out).toContain(`Model: ${OPUS}\n`);
    expect(out).toContain(task);
  });

  it("lists every run with its model and the start of its task, not the whole brief", async () => {
    const h = Handler.getInstance();
    const task = `Read-only review. ${"Look at every edge function. ".repeat(40)}`;
    for (const name of ["scout a", "scout b"]) {
      const { agentId } = h.attachExternalRun({ name, role: "read-only", task, modelPinned: OPUS });
      h.noteAgentModel(agentId, OPUS);
    }
    const lines = (await agentStatus()).split("\n");
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).toContain(`Model: ${OPUS} |`);
      expect(line).toContain("Task: Read-only review.");
      expect(line.length).toBeLessThan(400);
    }
  });
});

describe("the name a run goes by, asked by its session", () => {
  beforeEach(() => Handler.resetInstance());
  afterEach(() => Handler.resetInstance());

  it("is the name its spawner gave it, in its own session or one it borrowed, and nothing for a session that is no run", () => {
    const h = Handler.getInstance();
    const own = h.attachExternalRun({ name: "worker S-0b83f8", role: "code", task: "How this harness works: ..." });
    h.attachExternalRun({ name: "Steve", role: "assistant", task: "mail", runSessionId: "chat-borrowed" });
    expect(runNameOfSession(`agent-${own.agentId}`)).toBe("worker S-0b83f8");
    expect(runNameOfSession("chat-borrowed")).toBe("Steve");
    expect(runNameOfSession("chat-of-the-user")).toBeUndefined();
  });
});
