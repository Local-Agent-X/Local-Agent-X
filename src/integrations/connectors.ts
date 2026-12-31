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
import { DEFAULT_MAILBOX, listMailboxes, mailboxPasswordSecretNames, type Mailbox } from "../tools/email-config.js";
import { activeIntegrationRegistry } from "./registry.js";
import { asAccount } from "./accounts.js";
import { accountName, agentSecretNames } from "./auth.js";
import { baseUrlOf } from "./site.js";
import { integrationConnectorId, mailboxConnectorId, mcpConnectorId, normalizeTransport, transportTools, type IntegrationConfig } from "./types.js";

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
  /** For an Email connector: which mailbox (tools/email-config.ts) it is.
   *  Every mailbox carries the same mail tools; this is what an agent's
   *  switch for one mailbox gives it and the others don't. */
  mailbox?: string;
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

/** The sites a mailbox is read at on the web. Reads only the addresses
 *  (never the vault). */
function mailSignInSites(addresses: readonly string[]): string[] {
  const sites = new Set<string>();
  for (const address of addresses) {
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
    // Email's also include the vault entries the first mailbox's passwords are
    // actually read from, which email_setup may have pointed elsewhere.
    secrets: transport === "http" ? agentSecretNames(integration)
      : [...new Set([...integration.credentials.map((credential) => credential.name), ...(integration.id === EMAIL_INTEGRATION ? mailboxPasswordSecretNames(DEFAULT_MAILBOX) : [])])],
    ...(apiHost ? { apiHost } : {}),
    signInSites: transport === "http" ? (apiHost ? [registrableDomain(apiHost) ?? apiHost] : []) : mailSignInSites(defaultMailbox()?.addresses ?? []),
    ...(integration.id === EMAIL_INTEGRATION ? { mailbox: DEFAULT_MAILBOX } : {}),
  };
}

/** An integration's connectors: one, or one for each account signed in to it. */
function connectorsOf(integration: IntegrationConfig): Connector[] {
  const accounts = activeIntegrationRegistry()?.accounts(integration) ?? [];
  if (accounts.length === 0 || (accounts.length === 1 && accounts[0].key === "")) return [integrationConnector(integration)];
  return accounts.map((account) => ({
    ...integrationConnector(asAccount(integration, account)),
    id: integrationConnectorId(integration.id, account.key),
    name: `${integration.name} · ${accountName(account)}`,
  }));
}

const EMAIL_INTEGRATION = "email";

function defaultMailbox(): Mailbox | undefined {
  return listMailboxes().find((mailbox) => mailbox.id === DEFAULT_MAILBOX);
}

/** A mailbox beyond the first, as a connector of its own: the Email
 *  integration's tools, its own two passwords, its own name. */
function extraMailboxConnector(email: Connector, mailbox: Mailbox): Connector {
  return {
    ...email,
    id: mailboxConnectorId(mailbox.id),
    name: `${email.name} · ${mailbox.label}`,
    description: mailbox.addresses.join(", ") || email.description,
    secrets: mailboxPasswordSecretNames(mailbox.id),
    signInSites: mailSignInSites(mailbox.addresses),
    mailbox: mailbox.id,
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
  if (integrations.some((integration) => integration.id === EMAIL_INTEGRATION) || listMailboxes().length === 0) return [];
  const email = activeIntegrationRegistry()?.get(EMAIL_INTEGRATION);
  return email ? [email] : [];
}

/** Everything connected right now. Empty before the server has registered its
 *  integration registry, and for a server that is configured but not connected. */
export function connectedConnectors(): Connector[] {
  const installed = activeIntegrationRegistry()?.connected() ?? [];
  const base = installed.flatMap(connectorsOf);
  const synthesized = mailboxConnector(installed).map(integrationConnector);
  // The first mailbox is the Email connector itself (`integration:email`, the
  // switch agents already have); each further one is its own. When only
  // further ones are set up, the Email connector is their template but is not
  // listed: nothing would be behind its switch.
  const email = [...base, ...synthesized].find((connector) => connector.mailbox === DEFAULT_MAILBOX);
  const extra = email ? listMailboxes().filter((mailbox) => mailbox.id !== DEFAULT_MAILBOX).map((mailbox) => extraMailboxConnector(email, mailbox)) : [];
  const integrations = [...base, ...(defaultMailbox() ? synthesized : []), ...extra];
  const servers = MCPManager.getInstance().listServers().filter((server) => server.connected).map((server) => mcpConnector(server.name, server.toolCount));
  return [...integrations, ...servers];
}
