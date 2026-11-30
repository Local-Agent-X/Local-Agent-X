// While a process the agent started runs, the security layer's decisions read
// which loopback ports it holds, synchronously. On Windows that read is a
// ~2 s PowerShell query, and made inside the decision it froze the whole
// server on every tool call (2026-11-30: ten 5-8 s freezes in eleven minutes
// of a chat running a dev server). The pipeline reads it first, without
// holding the thread, so the decision finds the answer current.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { dispatchOne } from "./dispatch-one.test-helper.js";
import { setAriRequired } from "../ari-kernel/state.js";
import { _setOwnedListenerQueriesForTest, registerOwnedProcess, unregisterOwnedProcess } from "../tools/owned-listeners.js";
import type { ToolDefinition, ToolResult } from "../types.js";

const OWNER = 626262;
const status: ToolDefinition = {
  name: "status_stub",
  description: "",
  parameters: { type: "object", properties: {} },
  readOnly: true,
  concurrencySafe: true,
  execute: async (): Promise<ToolResult> => ({ content: "running" }),
} as unknown as ToolDefinition;

beforeAll(() => setAriRequired(false));
afterAll(() => setAriRequired(true));
afterEach(() => {
  unregisterOwnedProcess(OWNER);
  _setOwnedListenerQueriesForTest(undefined);
});

describe("a tool call while the agent's own server runs", () => {
  it("reads the owned ports off the server's thread before the security gates, never with the blocking query", async () => {
    let syncReads = 0;
    let asyncReads = 0;
    const table = { listeners: [{ port: 2024, pid: 700 }], procs: [{ pid: 700, ppid: OWNER }] };
    _setOwnedListenerQueriesForTest({
      now: () => { syncReads++; return table; },
      later: async () => { asyncReads++; return table; },
    });
    registerOwnedProcess(OWNER);
    const result = await dispatchOne(
      { id: "c1", name: "status_stub", args: {} },
      { toolMap: new Map([["status_stub", status]]), security: undefined as never, callContext: "api", sessionId: "owned-ports-chat" },
    );
    expect(result.content).toContain("running");
    expect(asyncReads).toBe(1);
    expect(syncReads).toBe(0);
  });
});
