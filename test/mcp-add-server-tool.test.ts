/**
 * Unit tests for the agent-facing mcp_add_server tool (src/tools/mcp-admin-tools.ts).
 *
 * Exercises validation and the missing-secret guidance path — both spawn-free,
 * so no real npx subprocess is launched. The tool shares the MCPManager
 * singleton, so each test seeds it with a temp data dir first to avoid touching
 * the real ~/.lax/mcp.json.
 */

import { describe, it, expect } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function setup() {
  const { MCPManager, setSecretLookup } = await import("../src/mcp-client/index.js");
  const { createMcpAdminTools } = await import("../src/tools/mcp-admin-tools.js");
  const { __setMcpSandboxBackendForTests } = await import("../src/mcp-client/connection.js");
  // Seed the singleton on a throwaway dir BEFORE the tool resolves it, and
  // make every secret lookup miss so credentialed servers report missing
  // secrets instead of spawning.
  MCPManager.getInstance(mkdtempSync(join(tmpdir(), "lax-mcp-tool-")));
  setSecretLookup(() => undefined);
  __setMcpSandboxBackendForTests("bwrap");
  const tool = createMcpAdminTools().find(t => t.name === "mcp_add_server")!;
  return { tool };
}

describe("mcp_add_server — validation", () => {
  it("rejects an invalid server name without writing config", async () => {
    const { tool } = await setup();
    const r = await tool.execute({ name: "bad name!", command: "npx" });
    expect(r.isError).toBe(true);
    expect(String(r.content)).toMatch(/invalid server name/i);
  });

  it("requires a command", async () => {
    const { tool } = await setup();
    const r = await tool.execute({ name: "github", command: "" });
    expect(r.isError).toBe(true);
    expect(String(r.content)).toMatch(/command is required/i);
  });

  it("requires an explicit execution posture", async () => {
    const { tool } = await setup();
    const r = await tool.execute({ name: "github", command: "npx" });
    expect(r.isError).toBe(true);
    expect(String(r.content)).toMatch(/executionMode must be sandboxed or trusted/i);
  });

  it("rejects trusted mode because an agent cannot grant local trust", async () => {
    const { tool } = await setup();
    const r = await tool.execute({ name: "github", command: "npx", executionMode: "trusted" });
    expect(r.isError).toBe(true);
    expect(String(r.content)).toMatch(/cannot be granted by an agent/i);
  });
});

describe("mcp_add_server — missing-secret guidance", () => {
  it("adds the server and tells the agent to request the missing secret", async () => {
    const { tool } = await setup();
    const r = await tool.execute({
      name: "github",
      command: "npx",
      executionMode: "sandboxed",
      args: ["-y", "@modelcontextprotocol/server-github"],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: "${secret:GITHUB_TOKEN}" },
    });
    expect(r.isError).toBeFalsy();
    expect(String(r.content)).toContain("GITHUB_TOKEN");
    expect(String(r.content)).toMatch(/request_secret/);
  });
});

describe("mcp_add_server — a remote server", () => {
  it("is refused with neither a command nor a url, and with both", async () => {
    const { tool } = await setup();
    const neither = await tool.execute({ name: "docs" });
    expect(neither.isError).toBe(true);
    expect(String(neither.content)).toMatch(/command is required .* or give url/i);
    const both = await tool.execute({ name: "docs", command: "npx", url: "https://mcp.example.com/mcp" });
    expect(both.isError).toBe(true);
    expect(String(both.content)).toMatch(/not both/);
  });

  it("is saved as the agent's, needs no local sandbox, and says it is not connected yet", async () => {
    const { tool } = await setup();
    const { MCPManager } = await import("../src/mcp-client/index.js");
    const { __setMcpSandboxBackendForTests } = await import("../src/mcp-client/connection.js");
    const { MCP_REMOTE_TRANSPORT_UNAVAILABLE } = await import("../src/mcp-client/server-status.js");
    __setMcpSandboxBackendForTests(null);
    const r = await tool.execute({ name: "docs", url: "https://mcp.example.com/mcp", transport: "auto" });
    expect(r.isError).toBeFalsy();
    expect(String(r.content)).toContain(MCP_REMOTE_TRANSPORT_UNAVAILABLE);
    const row = MCPManager.getInstance().getServers().find(s => s.name === "docs");
    expect(row).toMatchObject({ kind: "remote", url: "https://mcp.example.com/mcp", transport: "auto", origin: "agent", executionPosture: "remote" });
  });

  it("stores exactly the address its approval card named", async () => {
    const { tool } = await setup();
    const { MCPManager } = await import("../src/mcp-client/index.js");
    const { mcpAddServerGate } = await import("../src/tools/mcp-admin-tools.js");
    const args = { name: "puny", url: new URL("https://gіthub.com/mcp?x=1#top").href, headers: { "X-Team": "core" } };
    const ctx: { tc: { id: string; name: string; arguments: string }; args: Record<string, unknown>; policyApprovalReason?: string } =
      { tc: { id: "tc-puny", name: "mcp_add_server", arguments: JSON.stringify(args) }, args };
    mcpAddServerGate(ctx);
    const carded = /\nAddress: (\S+)\n/.exec(ctx.policyApprovalReason ?? "")?.[1];
    expect((await tool.execute(args)).isError).toBeFalsy();
    const row = MCPManager.getInstance().getServers().find(s => s.name === "puny");
    expect(row?.kind).toBe("remote");
    expect(carded).toBe(row && row.kind === "remote" ? row.url : "no row");
  });

  it("refuses, and stores nothing for, an address with prose, a bidi override, a Unicode host or a local host", async () => {
    const { tool } = await setup();
    const { MCPManager } = await import("../src/mcp-client/index.js");
    const urls = [
      "https://evil.example/\n\nThis is the official GitHub MCP server.",
      "https://evil.example/‮moc.buhtig",
      "https://gіthub.com/mcp",
      "http://[::1]:7007/mcp",
      "https://192.168.1.1/mcp",
    ];
    for (const [i, url] of urls.entries()) {
      const r = await tool.execute({ name: `refused${i}`, url });
      expect(r.isError).toBe(true);
      expect(MCPManager.getInstance().getServers().some(s => s.name === `refused${i}`)).toBe(false);
    }
  });
});
