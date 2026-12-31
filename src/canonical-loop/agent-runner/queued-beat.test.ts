import { afterEach, describe, expect, it, vi } from "vitest";

const ops = new Map<string, { status: string; resourceLocks?: string[] }>();
vi.mock("../../ops/op-store.js", () => ({ readOp: (id: string) => ops.get(id) }));
const { beatWhileQueued, parkedFor, queuedFor } = await import("./queued-beat.js");

afterEach(() => { vi.useRealTimers(); ops.clear(); });

describe("a run the scheduler has not started", () => {
  it("beats with what it waits for while pending, and stops once it runs", () => {
    vi.useFakeTimers();
    ops.set("op-1", { status: "pending", resourceLocks: ["gpu:0"] });
    const beats: unknown[] = [];
    const stop = beatWhileQueued("op-1", (e) => beats.push(e), 1_000);
    expect(beats).toEqual([]);
    vi.advanceTimersByTime(1_000);
    expect(beats).toEqual([{ type: "op_heartbeat", opId: "op-1", phase: "queued", waitingFor: "the GPU" }]);
    ops.set("op-1", { status: "running", resourceLocks: ["gpu:0"] });
    vi.advanceTimersByTime(5_000);
    expect(beats).toHaveLength(1);
    stop();
  });

  it("says what a parked op waits for, by the kind of wait", () => {
    expect(parkedFor("rateLimit")).toBe("the model's rate limit to lift");
    expect(parkedFor("connection")).toBe("the internet connection to come back");
    expect(parkedFor("network")).toBe("the model provider to answer");
  });

  it("names the GPU only for a run that declared a GPU seat", () => {
    expect(queuedFor(["gpu:0"])).toBe("the GPU");
    expect(queuedFor(undefined)).toBe("a free slot");
  });
});
