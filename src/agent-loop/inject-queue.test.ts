import { describe, it, expect, afterEach } from "vitest";
import {
  opConsumesInjects,
  pushInject,
  drainInjects,
  queuedInjectWithText,
  _resetInjectQueues,
} from "./inject-queue.js";

describe("opConsumesInjects", () => {
  it("returns true for the interactive chat thread", () => {
    expect(opConsumesInjects("chat_turn")).toBe(true);
  });

  it("returns true for spawned agents so the message bus reaches them", () => {
    // Regression: the agency message bus bridged inter-agent messages onto the
    // spawned agent's private session, but the drain/continue/extend gates were
    // hardcoded to chat_turn only, so those messages never landed mid-run.
    expect(opConsumesInjects("agent_spawn")).toBe(true);
  });

  it("returns false for freeform / delegated ops that must not steal chat injects", () => {
    expect(opConsumesInjects("freeform")).toBe(false);
    expect(opConsumesInjects("build_app")).toBe(false);
    expect(opConsumesInjects("")).toBe(false);
  });
});

describe("queuedInjectWithText — identical-text dedup", () => {
  const sessionId = "sess-dedup";
  afterEach(() => _resetInjectQueues());

  it("finds nothing when nothing is queued for the session", () => {
    expect(queuedInjectWithText(sessionId, "make it blue")).toBeUndefined();
  });

  it("finds an identical, un-drained copy that is waiting", () => {
    pushInject(sessionId, "make it blue");
    expect(queuedInjectWithText(sessionId, "make it blue")).toBeDefined();
    // A different message does not collide.
    expect(queuedInjectWithText(sessionId, "make it red")).toBeUndefined();
  });

  it("finds nothing again once the queue is drained — re-asking later is allowed", () => {
    pushInject(sessionId, "run the tests");
    expect(queuedInjectWithText(sessionId, "run the tests")).toBeDefined();
    drainInjects(sessionId);
    // The running turn consumed it; the same text is now a legitimate new ask.
    expect(queuedInjectWithText(sessionId, "run the tests")).toBeUndefined();
  });

  it("does not leak across sessions", () => {
    pushInject(sessionId, "deploy");
    expect(queuedInjectWithText("other-sess", "deploy")).toBeUndefined();
  });
});
