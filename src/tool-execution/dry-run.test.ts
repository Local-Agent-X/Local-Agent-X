// A dry-run session (the discovery eval's /api/eval/run) fakes every call so
// nothing happens, except tool_search: it only reads the catalog, and it is
// the route the eval measures, so a faked search would hide a real load.
import { describe, it, expect, vi, afterEach } from "vitest";
import type { ToolDefinition } from "../types.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";
import { markDryRunSession, unmarkDryRunSession } from "./resolve-tool.js";

const SESSION = "eval-dry-run-test";

function stub(name: string) {
  const execute = vi.fn(async () => ({ content: `${name} ran` }));
  const tool: ToolDefinition = { name, description: name, parameters: { type: "object", properties: {} }, execute };
  return { tool, execute };
}

afterEach(() => unmarkDryRunSession(SESSION));

describe("dry-run sessions", () => {
  it("fake an ordinary call and never run it", async () => {
    const bash = stub("bash");
    markDryRunSession(SESSION);
    const r = await dispatchOne({ id: "d1", name: "bash", args: { command: "rm -rf x" } },
      { toolMap: new Map([["bash", bash.tool]]), security: undefined as never, sessionId: SESSION, callContext: "api" });
    expect(bash.execute).not.toHaveBeenCalled();
    expect(r.content).toContain("[dry-run] tool_call captured: bash");
  });

  it("run tool_search for real, so a tool it loads is really loaded", async () => {
    const search = stub("tool_search");
    markDryRunSession(SESSION);
    const r = await dispatchOne({ id: "d2", name: "tool_search", args: { query: "setting" } },
      { toolMap: new Map([["tool_search", search.tool]]), security: undefined as never, sessionId: SESSION, callContext: "api" });
    expect(search.execute).toHaveBeenCalledTimes(1);
    expect(r.content).toContain("tool_search ran");
  });
});
