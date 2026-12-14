import { describe, it, expect, vi, beforeEach } from "vitest";

const pushed = vi.hoisted(() => [] as { agent: { id: string; parentSessionId?: string; runSessionId?: string }; status: string; result: string }[]);
vi.mock("./handler-completion.js", () => ({
  pushCompletionToParent: (agent: { id: string }, status: string, result: string) => { pushed.push({ agent, status, result }); },
}));

const opRows = vi.hoisted(() => new Map<string, { role: string; content: unknown }[]>());
vi.mock("../canonical-loop/store.js", () => ({
  readOpMessages: (opId: string) => opRows.get(opId) ?? [],
}));

import { followInterruptedWorkers, interruptedAgentId, interruptedWorkerOf, type InterruptedWorker } from "./interrupted-workers.js";
import type { Op } from "../ops/types.js";

const worker: InterruptedWorker = { opId: "op_1", sessionId: "agent-field-agent-9-mxlmcu0f", parentSessionId: "chat-1", task: "Fix the guard" };

describe("a worker the app was running when it stopped", () => {
  beforeEach(() => { pushed.length = 0; });

  it("is a chat's agent_spawn op whose runtime names the chat", () => {
    const op = {
      id: "op_1", type: "agent_spawn", task: "Fix the guard",
      runtimeDescriptor: { kind: "delegated-op", adapter: "provider-exact", sessionId: "agent-field-agent-9-mxlmcu0f", parentSessionId: "chat-1" },
    } as unknown as Op;
    expect(interruptedWorkerOf(op)).toEqual(worker);
    expect(interruptedWorkerOf({ ...op, type: "chat_turn" } as Op)).toBeNull();
    expect(interruptedWorkerOf({ ...op, runtimeDescriptor: { ...op.runtimeDescriptor, parentSessionId: undefined } } as unknown as Op)).toBeNull();
    expect(interruptedAgentId("agent-op-op_7")).toBeNull();
  });

  it("tells the chat that started it, once, where its work is and how to carry it on", async () => {
    const enders: ((state: string) => void)[] = [];
    const stops = vi.fn();
    followInterruptedWorkers([worker], { onEnd: (_opId, ended) => { enders.push(ended); return stops; } });
    expect(pushed).toEqual([]);
    enders[0]("failed");
    enders[0]("failed");
    expect(stops).toHaveBeenCalledTimes(1);
    // Keeping the worktree's work waits on git, so the chat hears a tick later.
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
    expect(pushed[0].agent).toMatchObject({ id: "field-agent-9-mxlmcu0f", parentSessionId: "chat-1", runSessionId: "agent-field-agent-9-mxlmcu0f" });
    expect(pushed[0].status).toBe("failed");
    expect(pushed[0].result).toContain("interrupted when Local Agent X stopped");
    expect(pushed[0].result).toContain('continue_branch "agent/field-agent-9-mxlmcu0f"');
  });

  it("an op that already ended when it was looked at is told about at once", async () => {
    const stop = vi.fn();
    followInterruptedWorkers([worker], { onEnd: (_opId, ended) => { ended("succeeded"); return stop; } });
    expect(stop).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
    expect(pushed[0].status).toBe("succeeded");
    expect(pushed[0].result).toContain("and finished");
  });

  // Its report was lost: the chat heard only where the branch was.
  it("carries the worker's own last report to its chat", async () => {
    opRows.set("op_1", [
      { role: "assistant", content: { text: "Looking at the guard." } },
      { role: "tool", content: { text: "ok" } },
      { role: "assistant", content: { text: "Fixed the guard in guard.ts; npm test passes (42)." } },
      { role: "assistant", content: { text: "" } },
    ]);
    followInterruptedWorkers([worker], { onEnd: (_opId, ended) => { ended("succeeded"); return () => {}; } });
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
    expect(pushed[0].result).toContain("Its report:\nFixed the guard in guard.ts; npm test passes (42).");
    opRows.clear();
  });
});
