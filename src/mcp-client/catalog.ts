/**
 * The catalog of MCP servers LAX knows by name, so the agent can add "the
 * Linear MCP" without inventing an address, and Settings can offer the same
 * list. GET /api/mcp/catalog serves it; mcp_add_server({ catalogId }) builds
 * an entry's config from it.
 *
 * How it is curated (docs/mcp-consuming-servers.md, "The server catalog"):
 *  - A remote entry is a server its vendor runs, at the address and with the
 *    sign-in the vendor's own documentation page (`docsUrl`) gives, read on
 *    the day in `checked`. No third-party or community host is listed.
 *  - A stdio entry is one of the servers the old Settings quick-add list
 *    offered; Settings now lists them from here. Those are the MCP project's reference servers,
 *    archived upstream and no longer maintained (tier `reference`). Slack's
 *    is not listed: npm marks every version of it no longer supported.
 *
 * An entry is data, never a grant: adding one goes through the same parsing
 * as an add by hand, the agent's add of one is always put to the user on a
 * card, and its host is not added to the strict web-access allowlist.
 */
import type { MCPRemoteAuthConfig, MCPRemoteTransportKind } from "./types.js";

/** `official`: run by the vendor whose service it reaches. `reference`: the MCP project's archived reference servers. */
export type MCPCatalogTier = "official" | "reference";

/**
 * How a remote entry signs in: none, the server's OAuth, or a vault secret
 * sent in a header as `<scheme> ${secret:NAME}`.
 */
export type MCPCatalogAuth = "none" | "oauth" | { header: string; secret: string; scheme: "Bearer" };

interface MCPCatalogEntryBase {
  id: string;
  label: string;
  /** What it gives the agent, in LAX's words. */
  description: string;
  tier: MCPCatalogTier;
  /** The page the address and sign-in were read from. */
  docsUrl: string;
  /** The day that page was read (YYYY-MM-DD). */
  checked: string;
  /** Vault secrets the entry's config references by `${secret:NAME}`. */
  requiredSecrets: readonly string[];
}

export interface MCPCatalogRemoteEntry extends MCPCatalogEntryBase {
  kind: "remote";
  url: string;
  transport: Extract<MCPRemoteTransportKind, "streamable-http" | "sse">;
  auth: MCPCatalogAuth;
  /** The host the address names, which every MCP request goes to. */
  hosts: readonly string[];
  /**
   * The hosts its OAuth sign-in reaches when they are not the address's
   * (authorization-server metadata, registration and token endpoints), known
   * at the time of writing. The sign-in flow must still discover the
   * authorization server from the server's metadata at run time and never
   * trust this list for anything but telling the user what strict web access
   * must allow.
   */
  signInHosts?: readonly string[];
}

export interface MCPCatalogStdioEntry extends MCPCatalogEntryBase {
  kind: "stdio";
  command: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
}

export type MCPCatalogEntry = MCPCatalogRemoteEntry | MCPCatalogStdioEntry;

const CHECKED = "2026-11-30";

function official(
  id: string, label: string, description: string, url: string, auth: MCPCatalogAuth, docsUrl: string,
  signInHosts?: string[],
): MCPCatalogRemoteEntry {
  return {
    id, label, description, tier: "official", kind: "remote", url, transport: "streamable-http", auth,
    hosts: [new URL(url).hostname], ...(signInHosts ? { signInHosts } : {}), docsUrl, checked: CHECKED,
    requiredSecrets: typeof auth === "object" ? [auth.secret] : [],
  };
}

const bearer = (secret: string): MCPCatalogAuth => ({ header: "Authorization", secret, scheme: "Bearer" });

const ARCHIVED_REFERENCE_DOCS = "https://github.com/modelcontextprotocol/servers-archived";

function reference(
  id: string, label: string, description: string, args: string[], env: Record<string, string>, requiredSecrets: string[],
): MCPCatalogStdioEntry {
  return {
    id, label, description, tier: "reference", kind: "stdio", command: "npx", args, env,
    docsUrl: ARCHIVED_REFERENCE_DOCS, checked: CHECKED, requiredSecrets,
  };
}

export const MCP_SERVER_CATALOG: readonly MCPCatalogEntry[] = [
  official("linear", "Linear", "Find, create and update Linear issues, projects and comments.",
    "https://mcp.linear.app/mcp", "oauth", "https://linear.app/docs/mcp"),
  official("notion", "Notion", "Search, read and edit pages and databases in a Notion workspace.",
    "https://mcp.notion.com/mcp", "oauth", "https://developers.notion.com/guides/mcp/get-started-with-mcp"),
  official("github", "GitHub", "Work with repositories, issues, pull requests and Actions on GitHub, signed in with a personal access token.",
    "https://api.githubcopilot.com/mcp/", bearer("GITHUB_TOKEN"),
    "https://docs.github.com/en/copilot/how-tos/copilot-in-your-ide/customize-copilot/extend-copilot-with-tools-and-context/set-up-the-github-mcp-server"),
  official("atlassian", "Atlassian (Jira and Confluence)", "Search and update Jira issues and Confluence pages.",
    "https://mcp.atlassian.com/v2/mcp", "oauth",
    "https://support.atlassian.com/atlassian-ai-gateway/docs/get-started-with-the-atlassian-remote-mcp-server/",
    ["auth.atlassian.com"]),
  official("sentry", "Sentry", "Look into Sentry errors, issues and releases.",
    "https://mcp.sentry.dev/mcp", "oauth", "https://mcp.sentry.dev/"),
  official("stripe", "Stripe", "Read and change Stripe objects (customers, payments, invoices, subscriptions) and search Stripe's docs.",
    "https://mcp.stripe.com/", "oauth", "https://docs.stripe.com/mcp", ["access.stripe.com"]),
  official("cloudflare", "Cloudflare", "Manage a Cloudflare account through its API: Workers, DNS, storage and more.",
    "https://mcp.cloudflare.com/mcp", "oauth",
    "https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/"),
  official("huggingface", "Hugging Face", "Search models, datasets, Spaces and papers on the Hugging Face Hub, signed in with an access token.",
    "https://huggingface.co/mcp", bearer("HF_TOKEN"), "https://github.com/huggingface/hf-mcp-server"),
  official("intercom", "Intercom (US)", "Search Intercom conversations and contacts in a US-hosted workspace.",
    "https://mcp.intercom.com/mcp", "oauth", "https://developers.intercom.com/docs/guides/mcp"),
  official("intercom-eu", "Intercom (EU)", "Search Intercom conversations and contacts in an EU-hosted workspace.",
    "https://mcp.eu.intercom.com/mcp", "oauth", "https://developers.intercom.com/docs/guides/mcp"),
  official("monday", "monday.com", "Read and update monday.com boards, items and columns.",
    "https://mcp.monday.com/mcp", "oauth", "https://developer.monday.com/api-reference/docs/integrate-with-monday-mcp",
    ["auth.monday.com"]),
  official("zapier", "Zapier", "Run the Zapier actions set up on your Zapier MCP server, signed in with its connection token.",
    "https://mcp.zapier.com/api/v1/connect", bearer("ZAPIER_MCP_TOKEN"), "https://docs.zapier.com/mcp/overview/how-connections-work"),
  reference("reference-github", "GitHub (archived reference server)", "The MCP project's archived GitHub server, run on this machine. No longer maintained upstream.",
    ["-y", "@modelcontextprotocol/server-github"], { GITHUB_PERSONAL_ACCESS_TOKEN: "${secret:GITHUB_TOKEN}" }, ["GITHUB_TOKEN"]),
  reference("reference-postgres", "PostgreSQL (archived reference server)", "The MCP project's archived Postgres server, run on this machine. No longer maintained upstream.",
    ["-y", "@modelcontextprotocol/server-postgres", "${secret:POSTGRES_URL}"], {}, ["POSTGRES_URL"]),
  reference("reference-puppeteer", "Puppeteer (archived reference server)", "The MCP project's archived browser-control server, run on this machine. No longer maintained upstream.",
    ["-y", "@modelcontextprotocol/server-puppeteer"], {}, []),
];

/** The catalog entry named `id`, or undefined. */
export function findMcpCatalogEntry(id: unknown): MCPCatalogEntry | undefined {
  return typeof id === "string" ? MCP_SERVER_CATALOG.find(e => e.id === id) : undefined;
}

/** What an add by hand of an entry would give: a remote server's address, transport, headers and auth, or a local server's command line run sandboxed. */
export type MCPCatalogAddInput =
  | { url: string; transport: MCPRemoteTransportKind; headers?: Record<string, string>; auth?: MCPRemoteAuthConfig }
  | { command: string; args: string[]; env?: Record<string, string>; executionMode: "sandboxed" };

/**
 * The fields an add by hand would give for `entry`, for the add path's own
 * parsing (remote-config.ts parseRemoteMcpServer, or the local-server checks)
 * to turn into the stored config, so a catalog add and an add by hand of the
 * same server store the same entry.
 */
export function mcpCatalogAddInput(entry: MCPCatalogEntry): MCPCatalogAddInput {
  if (entry.kind === "stdio") {
    const env = Object.keys(entry.env).length > 0 ? { env: { ...entry.env } } : {};
    return { command: entry.command, args: [...entry.args], ...env, executionMode: "sandboxed" };
  }
  const input: MCPCatalogAddInput = { url: entry.url, transport: entry.transport };
  if (entry.auth === "oauth") input.auth = { type: "oauth" };
  else if (typeof entry.auth === "object") input.headers = { [entry.auth.header]: `${entry.auth.scheme} \${secret:${entry.auth.secret}}` };
  return input;
}
