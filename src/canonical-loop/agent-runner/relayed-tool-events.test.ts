// A worker-process run's tool side spoke to its session, and nothing handed
// it to the run's caller: a card read "Worker activity 0" through 21 tool
// calls, and its tool ends, file changes and approvals never reached it.
import { describe, expect, it } from "vitest";
import { notifySessionEventObservers } from "../../chat-ws/session-event-observers.js";
import type { ServerEvent } from "../../types/server-events.js";
import { forwardRelayedToolEvents, TOOL_SIDE_EVENTS } from "./relayed-tool-events.js";

const start = { type: "tool_start", toolName: "bash", args: null, opId: "op-1", startedAt: 1 } as ServerEvent;
const end = { type: "tool_end", toolName: "bash", opId: "op-1" } as unknown as ServerEvent;
const changed = { type: "file_changes", opId: "op-1", files: [] } as unknown as ServerEvent;

describe("the tool side's events of a run whose tools run in the worker process", () => {
  it("reach its caller as they come back through its session: every kind the dispatcher sends", () => {
    const got: ServerEvent[] = [];
    const off = forwardRelayedToolEvents("op-1", "agent-run-1", (e) => got.push(e), () => true);
    for (const e of [start, end, changed]) notifySessionEventObservers("agent-run-1", e);
    off();
    expect(got.map((e) => e.type)).toEqual(["tool_start", "tool_end", "file_changes"]);
    expect([...TOOL_SIDE_EVENTS]).toEqual(expect.arrayContaining(["tool_progress", "approval_requested", "review_notice"]));
  });

  it("are not taken twice: not the text the run's own channel carries, not another op's, not a run in this process's", () => {
    const got: ServerEvent[] = [];
    const off = forwardRelayedToolEvents("op-1", "agent-run-2", (e) => got.push(e), () => true);
    notifySessionEventObservers("agent-run-2", { type: "stream", delta: "hi" } as ServerEvent);
    notifySessionEventObservers("agent-run-2", { ...start, opId: "op-other" } as ServerEvent);
    off();
    const local = forwardRelayedToolEvents("op-1", "agent-run-3", (e) => got.push(e), () => false);
    notifySessionEventObservers("agent-run-3", start);
    local();
    expect(got).toEqual([]);
  });

  it("stop when the run's subscription ends", () => {
    const got: ServerEvent[] = [];
    forwardRelayedToolEvents("op-1", "agent-run-4", (e) => got.push(e), () => true)();
    notifySessionEventObservers("agent-run-4", start);
    expect(got).toEqual([]);
  });
});
