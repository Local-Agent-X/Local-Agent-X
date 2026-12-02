// What the security pipeline knows about a connected MCP server's tools. A
// server tool has no policy row (it registers at runtime under a name the
// server chose), so the facts a row would carry come from the server's own
// tool listing: its `readOnlyHint` annotation decides whether the kernel
// judges a call as a read or a write. A tool the server does not mark
// read-only is a write — the protocol's default, and the honest one for a
// create, send or delete.

import type { MCPTool } from "./types.js";

// External MCP-server tools register dynamically (names like
// mcp_github_create_issue), so they can never appear in the static policy
// table. They are recognised by the `mcp_` prefix getAllTools() stamps on
// every server tool (src/mcp-client/index.ts).
const MCP_TOOL_PREFIX = "mcp_";
export function isMcpToolName(toolName: string): boolean {
  return toolName.startsWith(MCP_TOOL_PREFIX);
}

export interface McpToolFacts {
  readonly serverName: string;
  /** The server marked the tool `readOnlyHint: true`. */
  readonly readOnly: boolean;
}

const facts = new Map<string, McpToolFacts>();

/** The name a server tool registers under: `mcp_<server>_<tool>`. */
export function mcpToolName(serverName: string, toolName: string): string {
  return `mcp_${serverName}_${toolName}`;
}

/** Record a server's tools as listed at connect; replaces what it listed before. */
export function recordMcpServerTools(serverName: string, tools: ReadonlyArray<Pick<MCPTool, "name" | "annotations">>): void {
  forgetMcpServerTools(serverName);
  for (const tool of tools) {
    facts.set(mcpToolName(serverName, tool.name), { serverName, readOnly: tool.annotations?.readOnlyHint === true });
  }
}

export function forgetMcpServerTools(serverName: string): void {
  for (const [name, fact] of facts) if (fact.serverName === serverName) facts.delete(name);
}

/** The facts for a connected server tool; undefined for any other name. */
export function mcpToolFacts(name: string): McpToolFacts | undefined {
  return facts.get(name);
}

// The servers that are another Agent X: each answered its last `initialize`
// as one (types.ts AGENT_X_SERVER_NAME), a paired machine or one added by
// hand alike. A call to one of their tools has that Agent X run a turn, so
// the loop gate refuses it in a turn someone else started
// (tool-execution/peer-loop-gate.ts). Kept across a disconnect, unlike the
// listing's facts: a mark left over only refuses more, and the server's next
// initialize under that name replaces it. Matched by the name's prefix, not
// by the listing, so a tool the listing has not named yet, or a name another
// server's tool shares, is still one of theirs.
const agentXServers = new Set<string>();

/** Record whether the server `serverName` answered `initialize` as another Agent X. */
export function recordMcpServerIdentity(serverName: string, agentX: boolean): void {
  if (agentX) agentXServers.add(serverName);
  else agentXServers.delete(serverName);
}

/** True for a tool of a server that is another Agent X (a peer). */
export function isPeerMcpTool(toolName: string): boolean {
  for (const server of agentXServers) if (toolName.startsWith(mcpToolName(server, ""))) return true;
  return false;
}
