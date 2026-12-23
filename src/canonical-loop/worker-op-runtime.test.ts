// A figures-check pass waits its turn behind the run's other passes. Counted
// from submit, its deadline cancelled 50 passes overnight 2026-12-20, most of
// them seconds after they started, their model calls thrown away. A pass
// nobody watches is now given up only if it never started; running, its own
// wall clock bounds it and keeps its work. The pre-publish review, which
// someone is waiting on, still counts its wait.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const h = vi.hoisted(() => ({ state: "queued" as string | undefined, cancelled: [] as string[] }));
vi.mock("../ops/op-store.js", () => ({ readOp: () => (h.state ? { canonical: { state: h.state } } : null) }));
vi.mock("./control-api.js", () => ({ opCancel: (id: string) => { h.cancelled.push(id); return { ok: true }; } }));

const { armWorkerOpDeadline, assertRunsOnChatProvider, chatModelForWorkerOp } = await import("./worker-op-runtime.js");
const { createModelPinStore } = await import("../session/model-pin.js");

beforeEach(() => { vi.useFakeTimers(); h.cancelled = []; });
afterEach(() => { vi.useRealTimers(); });

describe("armWorkerOpDeadline", () => {
  it("queuedOnly: a pass still waiting for a lane is given up", () => {
    h.state = "queued";
    armWorkerOpDeadline("op_wait", 1_000, "verification", { queuedOnly: true });
    vi.advanceTimersByTime(1_000);
    expect(h.cancelled).toEqual(["op_wait"]);
  });

  it("queuedOnly: a pass that is running is left to its own wall clock", () => {
    h.state = "running";
    armWorkerOpDeadline("op_run", 1_000, "verification", { queuedOnly: true });
    vi.advanceTimersByTime(1_000);
    expect(h.cancelled).toEqual([]);
  });

  it("without it, a running op is cancelled at the deadline, its wait counted", () => {
    h.state = "running";
    armWorkerOpDeadline("op_review", 1_000, "publish-review");
    vi.advanceTimersByTime(1_000);
    expect(h.cancelled).toEqual(["op_review"]);
  });

  it("a finished op is never cancelled", () => {
    h.state = "succeeded";
    armWorkerOpDeadline("op_done", 1_000, "verification");
    vi.advanceTimersByTime(1_000);
    expect(h.cancelled).toEqual([]);
  });
});

// A chat on a model on this machine wrote a brief (2026-12-22); the figures
// check, its correction and the re-check ran on the default cloud model. A pass
// the harness submits for a chat runs on that chat's model.
describe("the model a harness-submitted pass runs on", () => {
  let dir: string;
  beforeEach(() => { vi.useRealTimers(); dir = mkdtempSync(join(tmpdir(), "worker-op-pin-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("is the pin of the chat the pass works for, with its think level", () => {
    const pins = createModelPinStore(join(dir, "pins.json"));
    pins.set("chat-local", { provider: "local", model: "muse-glimmer-1.5:30b", effort: "high" });
    expect(chatModelForWorkerOp({ sessionId: "chat-local" }, pins)).toMatchObject({
      provider: "local", model: "muse-glimmer-1.5:30b", effort: "high",
    });
  });

  it("is the default in settings for a chat with no pin of its own", () => {
    const pins = createModelPinStore(join(dir, "pins.json"));
    pins.set("chat-local", { provider: "local", model: "muse-glimmer-1.5:30b" });
    expect(chatModelForWorkerOp({ sessionId: "chat-other" }, pins)).toBeNull();
  });

  it("a pinned chat's pass is refused when it would run on another provider", () => {
    const pins = createModelPinStore(join(dir, "pins.json"));
    const pin = pins.set("chat-local", { provider: "local", model: "muse-glimmer-1.5:30b" });
    expect(() => assertRunsOnChatProvider(pin, "anthropic")).toThrow(/runs on local.*not sent to anthropic/);
    expect(() => assertRunsOnChatProvider(pin, "local")).not.toThrow();
    expect(() => assertRunsOnChatProvider(null, "anthropic")).not.toThrow();
  });
});
