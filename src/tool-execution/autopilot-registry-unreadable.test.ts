// A call that runs where an autopilot run's worktree says stops when the
// autopilot registry cannot be read: it used to run as if no autopilot run
// existed, outside the worktree and past the self_edit ceiling (worker parity
// audit, 2026-12-13).
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { executeToolCalls } from "./execute-tool.js";
import { setAriRequired } from "../ari-kernel/state.js";
import type { ToolDefinition } from "../types.js";

vi.mock("../autopilot/registry.js", () => { throw new Error("registry unreadable"); });

beforeAll(() => setAriRequired(false));
afterAll(() => setAriRequired(true));

describe("an unreadable autopilot registry", () => {
  it("refuses a cwd-reading call instead of running it unanchored", async () => {
    let ran = false;
    const tool = {
      name: "self_edit",
      description: "",
      parameters: { type: "object", properties: {} },
      execute: async () => { ran = true; return { content: "ok", isError: false }; },
    } as unknown as ToolDefinition;
    const results = await executeToolCalls(
      [{ id: "call-1", name: "self_edit", arguments: JSON.stringify({ task: "fix src/x.ts" }) }],
      new Map([["self_edit", tool]]), undefined as never, undefined, undefined, undefined, undefined, "autopilot-unreadable",
      undefined, undefined, undefined, undefined, undefined, "local",
    );
    expect(ran).toBe(false);
    expect(JSON.stringify(results)).toMatch(/could not be read/);
  });
});
