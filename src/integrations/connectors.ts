/**
 * What is connected to LAX, as one list: the connected integrations (GitHub,
 * Slack, email, ...) and the connected MCP servers. A personal agent has a
 * switch per entry (agents/personal-connectors.ts), off until the user turns
 * it on. This module only reads: switching a connector off for an agent never
 * uninstalls an integration, removes a secret or disconnects a server.
 */
import { MCPManager } from "../mcp-client/index.js";
import { mcpToolFacts } from "../mcp-client/tool-facts.js";
import { toolsTagged } from "../tool-registry.js";
import { activeIntegrationRegistry } from "./registry.js";
import { integrationConnectorId, mcpConnectorId, normalizeTransport, transportTools, type IntegrationConfig } from "./types.js";

export interface Connector {
  /** `integration:<id>` or `mcp:<server>`: what a personal agent's switch names. */
  id: string;
  kind: "integration" | "mcp";
  name: string;
  icon?: string;
  description: string;
  /** Does this connector carry `toolName`? An HTTP integration: the raw
   *  API-request tools. Email: its mail tools. An MCP server: its own tools. */
  carries(toolName: string): boolean;
  /** The names of the tools it carries, for building a run's tool list. */
  toolNames(): string[];
  /** The vault entries it uses; an agent with it switched on may use these. */
  secrets: readonly string[];
  /** The one host an HTTP integration's API lives on. */
  apiHost?: string;
}

function hostOf(baseUrl: string): string | undefined {
  try { return new URL(baseUrl).hostname.toLowerCase() || undefined; } catch { return undefined; }
}

function integrationConnector(integration: IntegrationConfig): Connector {
  const transport = normalizeTransport(integration.transport);
  const tools = transport === "http" ? toolsTagged("http-api") : transportTools(transport);
  const apiHost = transport === "http" ? hostOf(integration.baseUrl) : undefined;
  return {
    id: integrationConnectorId(integration.id),
    kind: "integration",
    name: integration.name,
    icon: integration.icon,
    description: integration.description,
    carries: (toolName) => tools.includes(toolName),
    toolNames: () => [...tools],
    secrets: integration.credentials.map((credential) => credential.name),
    ...(apiHost ? { apiHost } : {}),
  };
}

function mcpConnector(serverName: string, toolCount: number): Connector {
  return {
    id: mcpConnectorId(serverName),
    kind: "mcp",
    name: serverName,
    description: `MCP server, ${toolCount} ${toolCount === 1 ? "tool" : "tools"}`,
    // By the server each tool was listed by, never by a name prefix: `git`
    // must not admit `github`'s tools.
    carries: (toolName) => mcpToolFacts(toolName)?.serverName === serverName,
    toolNames: () => MCPManager.getInstance().getAllTools().filter((tool) => tool.mcpServerName === serverName).map((tool) => tool.name),
    secrets: [],
  };
}

/** Everything connected right now. Empty before the server has registered its
 *  integration registry, and for a server that is configured but not connected. */
export function connectedConnectors(): Connector[] {
  const integrations = (activeIntegrationRegistry()?.connected() ?? []).map(integrationConnector);
  const servers = MCPManager.getInstance().listServers().filter((server) => server.connected).map((server) => mcpConnector(server.name, server.toolCount));
  return [...integrations, ...servers];
}
