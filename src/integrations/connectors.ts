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
import { registrableDomain } from "../browser/registrable-domain.js";
import { getOwnEmailAddresses } from "../tools/email-config.js";
import { activeIntegrationRegistry } from "./registry.js";
import { agentSecretNames } from "./auth.js";
import { baseUrlOf } from "./site.js";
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
  /** The sites the user signs in to this service at, on the web: a browser
   *  signed in there reaches the service without the connector. An agent's
   *  settings say so when a connector is off and that other door is open. */
  signInSites: readonly string[];
}

function hostOf(baseUrl: string): string | undefined {
  try { return new URL(baseUrl).hostname.toLowerCase() || undefined; } catch { return undefined; }
}

// Where a mailbox is read on the web, by the address's domain. Any other
// domain is taken as its own webmail's site.
const WEBMAIL: Record<string, readonly string[]> = {
  "gmail.com": ["google.com"], "googlemail.com": ["google.com"],
  "outlook.com": ["live.com", "office.com", "microsoft.com"], "hotmail.com": ["live.com", "office.com", "microsoft.com"], "live.com": ["live.com", "office.com", "microsoft.com"],
  "icloud.com": ["icloud.com", "apple.com"], "me.com": ["icloud.com", "apple.com"],
};

/** The sites the configured mailbox is read at on the web. Reads only the
 *  address (never the vault). */
function mailSignInSites(): string[] {
  const sites = new Set<string>();
  for (const address of getOwnEmailAddresses()) {
    const domain = address.slice(address.lastIndexOf("@") + 1);
    for (const site of WEBMAIL[domain] ?? [registrableDomain(domain) ?? domain]) sites.add(site);
  }
  return [...sites];
}

function integrationConnector(integration: IntegrationConfig): Connector {
  const transport = normalizeTransport(integration.transport);
  const tools = transport === "http" ? toolsTagged("http-api") : transportTools(transport);
  const base = transport === "http" ? baseUrlOf(integration) : null;
  const apiHost = base ? hostOf(base) : undefined;
  return {
    id: integrationConnectorId(integration.id),
    kind: "integration",
    name: integration.name,
    icon: integration.icon,
    description: integration.description,
    carries: (toolName) => tools.includes(toolName),
    toolNames: () => [...tools],
    secrets: transport === "http" ? agentSecretNames(integration) : integration.credentials.map((credential) => credential.name),
    ...(apiHost ? { apiHost } : {}),
    signInSites: transport === "http" ? (apiHost ? [registrableDomain(apiHost) ?? apiHost] : []) : mailSignInSites(),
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
    signInSites: [],
  };
}

/** The Email connector when a mailbox is set up but the Email integration was
 *  never installed: the mailbox set up through the mail settings or email_setup
 *  (tools/email-config.ts), which every email tool already uses. Judged by the
 *  configured address, which reads no secret. */
function mailboxConnector(integrations: readonly IntegrationConfig[]): IntegrationConfig[] {
  if (integrations.some((integration) => integration.id === "email") || getOwnEmailAddresses().length === 0) return [];
  const email = activeIntegrationRegistry()?.get("email");
  return email ? [email] : [];
}

/** Everything connected right now. Empty before the server has registered its
 *  integration registry, and for a server that is configured but not connected. */
export function connectedConnectors(): Connector[] {
  const installed = activeIntegrationRegistry()?.connected() ?? [];
  const integrations = [...installed, ...mailboxConnector(installed)].map(integrationConnector);
  const servers = MCPManager.getInstance().listServers().filter((server) => server.connected).map((server) => mcpConnector(server.name, server.toolCount));
  return [...integrations, ...servers];
}
