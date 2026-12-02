import { afterEach, describe, expect, it } from "vitest";
import {
  forgetMcpServerTools, isPairedMachineTool, isPeerMcpTool, mcpToolFacts, mcpToolName, recordMcpServerIdentity, recordMcpServerTools,
} from "./tool-facts.js";

afterEach(() => {
  forgetMcpServerTools("github");
  forgetMcpServerTools("slack");
});

describe("MCP tool facts", () => {
  it("knows a connected server's tools under the name they register as", () => {
    recordMcpServerTools("github", [{ name: "create_issue" }, { name: "get_issue", annotations: { readOnlyHint: true } }]);
    expect(mcpToolName("github", "create_issue")).toBe("mcp_github_create_issue");
    expect(mcpToolFacts("mcp_github_create_issue")).toEqual({ serverName: "github", readOnly: false });
    expect(mcpToolFacts("mcp_github_get_issue")).toEqual({ serverName: "github", readOnly: true });
    expect(mcpToolFacts("mcp_github_never_listed")).toBeUndefined();
  });

  it("is a write unless the server says read-only: an absent or false hint is a write", () => {
    recordMcpServerTools("slack", [
      { name: "post_message" },
      { name: "delete_message", annotations: { readOnlyHint: false, destructiveHint: true } },
      { name: "list_channels", annotations: { readOnlyHint: true } },
    ]);
    expect(mcpToolFacts("mcp_slack_post_message")?.readOnly).toBe(false);
    expect(mcpToolFacts("mcp_slack_delete_message")?.readOnly).toBe(false);
    expect(mcpToolFacts("mcp_slack_list_channels")?.readOnly).toBe(true);
  });

  it("a reconnect replaces the listing, and a disconnect forgets only that server", () => {
    recordMcpServerTools("github", [{ name: "old_tool" }]);
    recordMcpServerTools("slack", [{ name: "post_message" }]);
    recordMcpServerTools("github", [{ name: "new_tool" }]);
    expect(mcpToolFacts("mcp_github_old_tool")).toBeUndefined();
    expect(mcpToolFacts("mcp_github_new_tool")).toBeDefined();
    forgetMcpServerTools("github");
    expect(mcpToolFacts("mcp_github_new_tool")).toBeUndefined();
    expect(mcpToolFacts("mcp_slack_post_message")).toBeDefined();
  });
});

describe("which tools are another Agent X's (a peer's)", () => {
  afterEach(() => {
    recordMcpServerIdentity("office", false);
    forgetMcpServerTools("office");
  });

  it("are every tool of a server that answered as one, listed or not, and no other server's", () => {
    recordMcpServerIdentity("office", true);
    recordMcpServerIdentity("github", false);
    recordMcpServerTools("office", [{ name: "ask" }]);
    expect(isPeerMcpTool("mcp_office_ask")).toBe(true);
    expect(isPeerMcpTool("mcp_office_task_stop")).toBe(true);
    expect(isPeerMcpTool("mcp_github_create_issue")).toBe(false);
    expect(isPeerMcpTool("mcp_officehub_ask")).toBe(false);
    expect(isPeerMcpTool("office_ask")).toBe(false);
  });

  it("stay a peer's across a disconnect, and stop being one when the name next answers as another server", () => {
    recordMcpServerIdentity("office", true);
    recordMcpServerTools("office", [{ name: "ask" }]);
    forgetMcpServerTools("office");
    expect(isPeerMcpTool("mcp_office_ask")).toBe(true);
    recordMcpServerIdentity("office", false);
    expect(isPeerMcpTool("mcp_office_ask")).toBe(false);
  });
});

describe("a machine this one paired with", () => {
  afterEach(() => { for (const s of ["office", "office_x", "hub"]) { forgetMcpServerTools(s); recordMcpServerIdentity(s, false); } });

  it("is another Agent X whatever it answers, so its own answer never takes the loop gate off it", () => {
    recordMcpServerIdentity("office", false, true);
    recordMcpServerTools("office", [{ name: "ask" }]);
    expect(isPeerMcpTool("mcp_office_ask")).toBe(true);
    expect(isPairedMachineTool("mcp_office_ask")).toBe(true);
  });

  it("its tools are the paired machine's by exact name, and none while it is disconnected", () => {
    recordMcpServerIdentity("office", true, true);
    recordMcpServerTools("office", [{ name: "ask" }]);
    expect(isPairedMachineTool("mcp_office_ask")).toBe(true);
    expect(isPairedMachineTool("mcp_office_ask_more")).toBe(false);
    // A server added by hand that answers as an Agent X is a peer, never the owner's own machine.
    recordMcpServerIdentity("hub", true);
    recordMcpServerTools("hub", [{ name: "ask" }]);
    expect(isPeerMcpTool("mcp_hub_ask")).toBe(true);
    expect(isPairedMachineTool("mcp_hub_ask")).toBe(false);
    forgetMcpServerTools("office");
    expect(isPairedMachineTool("mcp_office_ask")).toBe(false);
  });

  it("a name another server's listing also registers is never the paired machine's", () => {
    recordMcpServerIdentity("office", true, true);
    recordMcpServerTools("office", [{ name: "x_ask" }]);
    recordMcpServerTools("office_x", [{ name: "ask" }]);
    expect(mcpToolName("office", "x_ask")).toBe(mcpToolName("office_x", "ask"));
    expect(isPairedMachineTool("mcp_office_x_ask")).toBe(false);
    forgetMcpServerTools("office_x");
    expect(isPairedMachineTool("mcp_office_x_ask")).toBe(true);
  });
});
