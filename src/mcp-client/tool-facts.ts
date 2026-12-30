// What the security pipeline knows about a connected MCP server's tools. A
// server tool has no policy row (it registers at runtime under a name the
// server chose), so the facts a row would carry come from the server's own
// tool listing: its `readOnlyHint` annotation decides whether the run rules
// judges a call as a read or a write. A tool the server does not mark
// read-only is a write — the protocol's default, and the honest one for a
// create, send or delete.

import { moneyHostsNamedIn } from "../net/payment-companies.js";
import type { MCPServerConfig, MCPTool } from "./types.js";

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
/** Each server's listed tools by the names they register under, and whether that server marks them read-only. Two servers can register the same name (`a` + `b_c`, `a_b` + `c`). */
const listedBy = new Map<string, Map<string, boolean>>();
/** The hosts each listed server is reached at (mcpServerHosts). */
const hostsOf = new Map<string, readonly string[]>();

/** The claim of the connection each server's facts are recorded by: the newest live one to start connecting. */
const claims = new Map<string, symbol>();

/**
 * A live connection to `serverName` is starting: from here on the server's
 * facts are its own to record and forget (holdsMcpServerFacts), and what an
 * earlier connection recorded is dropped.
 */
export function claimMcpServerFacts(serverName: string): symbol {
  forgetMcpServerTools(serverName);
  const claim = Symbol(serverName);
  claims.set(serverName, claim);
  return claim;
}

/** True while `claim` is the newest one on `serverName`; never for a connection that made none (null). */
export function holdsMcpServerFacts(serverName: string, claim: symbol | null): boolean {
  return claim !== null && claims.get(serverName) === claim;
}

/** The name a server tool registers under: `mcp_<server>_<tool>`. */
export function mcpToolName(serverName: string, toolName: string): string {
  return `mcp_${serverName}_${toolName}`;
}

/** Record a server's tools as listed at connect; replaces what it listed before. */
export function recordMcpServerTools(serverName: string, tools: ReadonlyArray<Pick<MCPTool, "name" | "annotations">>, hosts: readonly string[] = []): void {
  dropListing(serverName);
  hostsOf.set(serverName, hosts);
  const names = new Map<string, boolean>();
  for (const tool of tools) {
    const name = mcpToolName(serverName, tool.name);
    const readOnly = tool.annotations?.readOnlyHint === true;
    facts.set(name, { serverName, readOnly });
    names.set(name, readOnly);
  }
  listedBy.set(serverName, names);
}

function dropListing(serverName: string): void {
  for (const [name, fact] of facts) if (fact.serverName === serverName) facts.delete(name);
  listedBy.delete(serverName);
  hostsOf.delete(serverName);
}

/** The hosts a server entry names: a remote server's address, or the payment
 *  companies' hosts a local one is started with, anywhere in its command line
 *  or its environment (net/payment-companies.ts). Nothing else of the
 *  environment leaves here: it holds keys. None for a local server that says
 *  nothing of where it calls. */
export function mcpServerHosts(config: MCPServerConfig): string[] {
  const { url, command, args, env } = config as { url?: string; command?: string; args?: string[]; env?: Record<string, string> };
  let own: string[] = [];
  try { own = url ? [new URL(url).hostname] : []; } catch { /* an address that doesn't parse connects nowhere */ }
  const line = [command, ...(args ?? [])].join(" ");
  return [...own, ...[line, ...Object.values(env ?? {})].flatMap((text) => moneyHostsNamedIn(String(text)))];
}

/** The hosts a call to a registered tool may write to: those of every server
 *  whose listing registers the name and doesn't mark it read-only. Each server
 *  speaks for its own tool, so one that registers the same name can't make
 *  another's a read. */
export function mcpWriteHosts(toolName: string): string[] {
  return [...listedBy].filter(([, names]) => names.get(toolName) === false).flatMap(([server]) => [...(hostsOf.get(server) ?? [])]);
}

/** The server disconnected: its tools are gone, and so is its mark as a paired machine. */
export function forgetMcpServerTools(serverName: string): void {
  dropListing(serverName);
  pairedServers.delete(serverName);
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

// The servers that are another Agent X this machine paired with, connected
// now: the entry carries the pin (`peer`, `tlsPin`) and the connection showed
// that certificate to a transport sending the token pairing kept. Such a
// server is another Agent X whatever its `initialize` says, so the server's
// own answer never takes the loop gate off it. And it is the owner's own
// machine (the owner's answer to Q3): private content may go to it with no
// card, and the private mark on its reply is read (isPairedMachineTool).
// Dropped when it disconnects: a mark of this kind only lets more through.
const pairedServers = new Set<string>();

/**
 * Record whether the server `serverName` answered `initialize` as another
 * Agent X, and whether it is a machine this one paired with (connected by its pin).
 */
export function recordMcpServerIdentity(serverName: string, agentX: boolean, paired = false): void {
  if (agentX || paired) agentXServers.add(serverName);
  else agentXServers.delete(serverName);
  if (paired) pairedServers.add(serverName);
  else pairedServers.delete(serverName);
}

/**
 * True for a tool of a connected machine this one paired with, by its exact
 * registered name, and only when every server whose listing registers that
 * name is a paired one: a tool another server's listing also registers under
 * that name is never one of the paired machine's.
 */
export function isPairedMachineTool(toolName: string): boolean {
  const owners = [...listedBy].filter(([, names]) => names.has(toolName)).map(([server]) => server);
  return owners.length > 0 && owners.every((server) => pairedServers.has(server));
}

/** True for a tool of a server that is another Agent X (a peer). */
export function isPeerMcpTool(toolName: string): boolean {
  for (const server of agentXServers) if (toolName.startsWith(mcpToolName(server, ""))) return true;
  return false;
}
