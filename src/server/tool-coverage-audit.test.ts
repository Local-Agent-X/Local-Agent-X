import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolPolicy } from "../tool-policy/index.js";
import type { ToolDefinition } from "../types.js";

const calls = vi.hoisted(() => [] as unknown[][]);
const errors = vi.hoisted(() => [] as string[]);
vi.mock("../tool-policy/index.js", () => ({
  auditPolicyCoverage: (names: string[], policy: unknown) => { calls.push(["audit policy", names, policy]); return "policy report"; },
  printPolicyCoverageReport: (report: unknown) => { calls.push(["print policy", report]); },
}));
vi.mock("../logger.js", () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {}, error: (line: string) => { errors.push(line); } }) }));

import { reportToolCoverage } from "./tool-coverage-audit.js";

const tool = (name: string): ToolDefinition => ({ name, description: "", parameters: {}, execute: async () => ({ content: "" }) });

describe("boot tool-coverage report", () => {
  beforeEach(() => { calls.length = 0; errors.length = 0; });

  it("audits each tool once across both surfaces", async () => {
    const toolPolicy = {} as ToolPolicy;
    await reportToolCoverage({
      allAgentTools: [tool("read"), tool("bash")],
      bridgeTools: [tool("bash"), tool("mcp_notes_add")],
      toolPolicy,
    });
    const names = ["read", "bash", "mcp_notes_add"];
    expect(calls).toEqual([
      ["audit policy", names, toolPolicy],
      ["print policy", "policy report"],
    ]);
    expect(calls[0][2]).toBe(toolPolicy);
    expect(errors).toEqual([]);
  });

  it("names a tool nobody classified, since every call to it is refused", async () => {
    await reportToolCoverage({ allAgentTools: [tool("read"), tool("brand_new_tool")], bridgeTools: [], toolPolicy: {} as ToolPolicy });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("1 of 2 tools");
    expect(errors[0]).toContain("brand_new_tool");
  });
});
