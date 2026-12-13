// A spawned agent's card counts its tool starts as activity. A run whose tools
// run in the worker process sends none from the dispatcher there, so its
// relayed canonical tool_started stands in (relayed-tool-start.ts): its card
// read "Worker activity 0" through 21 tool calls (2026-12-13).
import { afterEach, describe, expect, it } from "vitest";

import { dispatchesElsewhere, relayedToolStart } from "./relayed-tool-start.js";
import { newOpId, writeOp } from "../../ops/op-store.js";
import { createAgentOperation } from "./run.js";
import { projectCanonicalEvent } from "../event-emitter.js";
import { subscribeOpEvents } from "../control-api.js";
import type { CanonicalEvent } from "../types.js";
import type { Op } from "../../ops/types.js";

function started(opId: string, body: Record<string, unknown> | null = { turnIdx: 0, tool: "write", argsHash: "h" }): CanonicalEvent {
  return { opId, seq: 4, type: "tool_started", ts: "2026-12-13T22:00:21.654Z", body };
}

const placed = (backendId: string | null): Op => {
  const op = createAgentOperation({ opType: "agent_spawn", userMessage: "build it", contextPack: {} as Op["contextPack"], lane: "agent", sessionId: "chat-relay" });
  op.id = newOpId("agent_spawn");
  if (backendId) {
    op.canonical = { ...(op.canonical ?? {}), executionPlacement: { schemaVersion: 1, backendId, targetId: "t", disposition: "ready", wakeToken: null, wakeRequestedAt: null, revision: 1 } } as Op["canonical"];
  }
  writeOp(op);
  return op;
};

describe("relayedToolStart", () => {
  it("is the tool_start the card counts, for a run dispatched elsewhere", () => {
    expect(relayedToolStart(started("op_a"), () => true)).toEqual({
      type: "tool_start", toolName: "write", args: null, opId: "op_a", startedAt: Date.parse("2026-12-13T22:00:21.654Z"),
    });
  });

  it("is nothing for a run in this process, whose dispatcher already sent it", () => {
    expect(relayedToolStart(started("op_a"), () => false)).toBeNull();
  });

  it("is nothing for any other event, or a tool_started that names no tool", () => {
    expect(relayedToolStart({ ...started("op_a"), type: "tool_finished" }, () => true)).toBeNull();
    expect(relayedToolStart(started("op_a", {}), () => true)).toBeNull();
    expect(relayedToolStart(started("op_a", null), () => true)).toBeNull();
  });
});

describe("dispatchesElsewhere reads the op's placement", () => {
  it("is true for the worker process, false in this process or before placement", () => {
    expect(dispatchesElsewhere(placed("local-process").id)).toBe(true);
    expect(dispatchesElsewhere(placed("in-process").id)).toBe(false);
    expect(dispatchesElsewhere(placed(null).id)).toBe(false);
    expect(dispatchesElsewhere("op_never_written")).toBe(false);
  });
});

describe("a relayed tool_started reaches a run watcher as a tool_start", () => {
  const offs: Array<() => void> = [];
  afterEach(() => { for (const off of offs.splice(0)) off(); });

  it("for a process-placed run, through the same canonical event the relay projects", () => {
    const op = placed("local-process");
    const seen: unknown[] = [];
    offs.push(subscribeOpEvents(op.id, (event) => { const s = relayedToolStart(event); if (s) seen.push(s); }));

    projectCanonicalEvent(started(op.id), true, "chat-relay");

    expect(seen).toEqual([expect.objectContaining({ type: "tool_start", toolName: "write", opId: op.id })]);
  });
});
