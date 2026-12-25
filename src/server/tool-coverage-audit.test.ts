import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolPolicy } from "../tool-policy/index.js";
import type { ToolDefinition } from "../types.js";

const calls = vi.hoisted(() => [] as unknown[][]);
vi.mock("../tool-policy/index.js", () => ({
  auditPolicyCoverage: (names: string[], policy: unknown) => { calls.push(["audit policy", names, policy]); return "policy report"; },
  printPolicyCoverageReport: (report: unknown) => { calls.push(["print policy", report]); },
}));
vi.mock("../ari-kernel/index.js", () => ({
  auditKernelCoverage: (names: string[]) => { calls.push(["audit kernel", names]); return "kernel report"; },
  printKernelCoverageReport: (report: unknown) => { calls.push(["print kernel", report]); },
}));

import { reportToolCoverage } from "./tool-coverage-audit.js";

const tool = (name: string): ToolDefinition => ({ name, description: "", parameters: {}, execute: async () => ({ content: "" }) });

describe("boot tool-coverage report", () => {
  beforeEach(() => { calls.length = 0; });

  it("audits each tool once across both surfaces, policy report first, then the kernel's", async () => {
    const toolPolicy = {} as ToolPolicy;
    await reportToolCoverage({
      allAgentTools: [tool("read"), tool("bash")],
      bridgeTools: [tool("bash"), tool("bridge_only")],
      toolPolicy,
    });
    const names = ["read", "bash", "bridge_only"];
    expect(calls).toEqual([
      ["audit policy", names, toolPolicy],
      ["print policy", "policy report"],
      ["audit kernel", names],
      ["print kernel", "kernel report"],
    ]);
    expect(calls[0][2]).toBe(toolPolicy);
  });
});
