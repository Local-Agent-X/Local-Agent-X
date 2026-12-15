import { describe, expect, it, vi } from "vitest";

vi.mock("../agency/handler.js", () => ({ Handler: { getInstance: () => ({ noteAgentModelWork: vi.fn() }) } }));
const { relayAgentHeartbeat } = await import("./agent-heartbeat.js");

describe("a worker run's heartbeat on the Agents panel", () => {
  it("says what a queued run waits for, with no activity time, and keeps the build's silence watch from ending it", () => {
    const frames: unknown[] = [];
    const activity = vi.fn();
    relayAgentHeartbeat("a1", { phase: "queued", waitingFor: "the GPU" }, activity, (f) => frames.push(f));
    expect(frames).toEqual([{ type: "agent-update", agentId: "a1", queuedFor: "the GPU" }]);
    expect(activity).toHaveBeenCalledWith("a1");
  });

  it("clears the wait once the run beats from its model", () => {
    const frames: Array<Record<string, unknown>> = [];
    relayAgentHeartbeat("a1", { phase: "model" }, vi.fn(), (f) => frames.push(f as Record<string, unknown>));
    expect(frames[0]).toMatchObject({ type: "agent-update", agentId: "a1", queuedFor: "", awaitingModel: true });
  });
});
