import type { ToolDefinition, ToolResult } from "../types.js";
import { isRemoteMcpServer, type MCPRemoteServerConfig, type MCPServerConfig } from "../mcp-client/types.js";
import type { ToolCallContext } from "../tool-execution/context.js";
import { addAsk } from "../tool-execution/standing-asks.js";
import { quotedName } from "../tool-execution/card-words.js";
import { MCPManager, expandPlaceholders } from "../mcp-client/index.js";
import { localNetworkHost, parseRemoteMcpServer } from "../mcp-client/remote-config.js";
import { MCP_SERVER_CATALOG, findMcpCatalogEntry, mcpCatalogAddInput } from "../mcp-client/catalog.js";
import { strictWebAccessRefusedHost } from "../security/layer/index.js";
import { wrapExternalContent } from "../sanitize.js";

const NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

const ok = (content: string): ToolResult => ({ content });
const fail = (content: string): ToolResult => ({ content, isError: true });

/**
 * Text an MCP server wrote (its tool names, its own error text), as the model
 * gets it: wrapped as external content, apart from this tool's own words. A
 * row's server text is already masked and cut (server-status.ts); the wrap
 * also redacts any known secret.
 */
const serverWrote = (name: string, text: string): string => wrapExternalContent(text, `mcp:${name}`);

/**
 * The server an mcp_add_server call adds, exactly as it is stored, or why the
 * call is refused: a local server (`command`) or a remote one (`url`), which
 * is stamped as the agent's.
 */
function requestedServer(args: Record<string, unknown>): { name: string; config: MCPServerConfig } | { error: string } {
  const name = String(args.name || "").trim();
  const command = String(args.command || "").trim();
  const hasUrl = typeof args.url === "string" && args.url.trim() !== "";
  if (!NAME_RE.test(name)) return { error: "Invalid server name — use 1-64 chars: letters, digits, _ or -." };
  if (!leftOut(args.catalogId)) return catalogServer(name, args);
  if (hasUrl && command) return { error: "Give either command (a local server) or url (a remote server), not both." };
  if (hasUrl) {
    const remote = parseRemoteMcpServer({ url: args.url, transport: args.transport, headers: args.headers }, "agent");
    return "error" in remote ? remote : { name, config: remote.config };
  }
  if (!command) return { error: "command is required (e.g. \"npx\") for a local server, or give url for a remote one." };
  const executionMode = args.executionMode === "trusted" ? "trusted" : args.executionMode === "sandboxed" ? "sandboxed" : null;
  if (!executionMode) return { error: "executionMode must be sandboxed or trusted." };
  if (executionMode === "trusted") return { error: "Trusted MCP execution cannot be granted by an agent or synced config. Ask the user to add and approve this server in Settings → Tools & Integrations → MCP servers." };

  const argList = Array.isArray(args.args) ? args.args.filter(a => typeof a === "string").map(String) : [];
  const env: Record<string, string> = {};
  if (args.env && typeof args.env === "object" && !Array.isArray(args.env)) {
    for (const [k, v] of Object.entries(args.env as Record<string, unknown>)) {
      if (typeof v === "string" && k.trim()) env[k.trim()] = v;
    }
  }
  const config: MCPServerConfig = { command, args: argList, disabled: false, executionMode };
  if (Object.keys(env).length > 0) config.env = env;
  return { name, config };
}

/** The arguments a catalog entry fills in, so a call naming one may give none of them. */
const CATALOG_FILLED_ARGS = ["command", "url", "transport", "headers", "args", "env", "executionMode"] as const;

/**
 * An optional argument the call did not really give: missing, or sent empty
 * (null, "", [] or {}), as some providers send every parameter they were not
 * asked to fill.
 */
function leftOut(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  return typeof value === "object" && Object.keys(value).length === 0;
}

/**
 * The server a `catalogId` names, built from what an add by hand of it would
 * give (mcp-client/catalog.ts) and read by the same path as one, so the
 * stored entry and the approval card are those of the same server added by
 * address or command.
 */
function catalogServer(name: string, args: Record<string, unknown>): { name: string; config: MCPServerConfig } | { error: string } {
  const given = CATALOG_FILLED_ARGS.filter(key => !leftOut(args[key]));
  if (given.length > 0) return { error: `catalogId fills in the server's details itself; give only name and catalogId, not ${given.join(", ")}.` };
  const entry = findMcpCatalogEntry(args.catalogId);
  if (!entry) return { error: `No MCP catalog entry "${String(args.catalogId)}". Known: ${MCP_SERVER_CATALOG.map(e => e.id).join(", ")}.` };
  const input = mcpCatalogAddInput(entry);
  if (!("url" in input)) return requestedServer({ name, ...input });
  const remote = parseRemoteMcpServer(input, "agent");
  return "error" in remote ? remote : { name, config: remote.config };
}

/**
 * Under strict web access, what the user must allow before a remote server
 * can be reached, or "" when its host is reachable. No host is allowed on
 * the user's behalf, a catalog server's included: they choose to. Calling
 * again is only offered when allowing the host is all the server waits on.
 */
function strictWebAccessNote(url: string, thenRetry: boolean): string {
  const host = strictWebAccessRefusedHost(url);
  if (!host) return "";
  const next = thenRetry ? ", then call mcp_add_server again with the same arguments to connect." : " as well.";
  return `\nWeb access is strict and does not allow ${host}. Tell the user to allow ${host} in Settings → Security → Web access${next}`;
}

/**
 * For a remote server that needs a sign-in (its row reads needs-sign-in), why
 * it cannot connect yet: only the user starts a sign-in, from its Settings
 * row, so calling again will not change it.
 */
const OAUTH_SIGN_IN_NOTE = "\nThis server needs the user to sign in with OAuth, and LAX holds no sign-in for it. "
  + "The entry is saved and will connect once the user signs in: ask them to press Sign in on its row under Settings → Tools & Integrations → MCP Servers. "
  + "Calling mcp_add_server again will not connect it before then.";

/**
 * The vault secrets `config` hands to the server: every name the connect-time
 * expansion substitutes (mcp-client/placeholders.ts) in what goes to it (a
 * local server's command, args and env; a remote server's headers), whether
 * the vault holds it yet or not. Asking the expansion itself keeps this list
 * from drifting from what the server actually receives.
 */
function secretsHandedOver(config: MCPServerConfig): string[] {
  const values = isRemoteMcpServer(config)
    ? Object.values(config.headers ?? {})
    : [config.command, ...(config.args ?? []), ...Object.values(config.env ?? {})];
  const names = new Set<string>();
  for (const value of values) {
    const { resolved, missing } = expandPlaceholders(value);
    for (const n of [...resolved, ...missing]) names.add(n);
  }
  return [...names].sort();
}

/**
 * A `${secret:NAME}` reference, in the grammar the connect-time expansion
 * reads (placeholders.ts), so anything it would not expand, such as a
 * malformed reference carrying pasted text, is shown and cut like any literal.
 */
const SECRET_REF_RE = /(\$\{secret:[A-Z0-9_]+\})/;
/** How much of a literal header value the card shows; enough to recognize it, not a page of pasted text. */
const CARD_HEADER_LITERAL_MAX = 64;

/**
 * A header value as the card shows it: a `${secret:NAME}` reference by its
 * name (the value stays in the vault), and each literal run as written, cut
 * to 64 characters. The literal text is shown because it leaves the machine
 * with every request, and the person approving is the only check on it.
 */
function cardHeaderValue(value: string): string {
  return value.split(SECRET_REF_RE)
    .map((part, i) => (i % 2 === 1 || part.length <= CARD_HEADER_LITERAL_MAX ? part : `${part.slice(0, CARD_HEADER_LITERAL_MAX)}…`))
    .join("");
}

/**
 * The card for a remote server the agent adds: always asked. It names the
 * host on a line of its own in the form a transport contacts (punycode, so a
 * look-alike name cannot pass for another), the whole stored address, every
 * header sent there, and any saved secret those headers carry. A device on
 * the local network is said to be one, in plain words (the owner's ruling,
 * 2026-11-30): approving lets LAX reach that device for this server.
 */
function remoteAddReason(name: string, config: MCPRemoteServerConfig, secrets: string[]): string {
  const one = secrets.length === 1;
  const headers = Object.entries(config.headers ?? {}).map(([header, value]) => `\nHeader ${header}: ${cardHeaderValue(value)}`).join("");
  const sends = secrets.length === 0 ? ""
    : `\nEvery request to it would carry your saved ${one ? "secret" : "secrets"} ${secrets.join(", ")}.`;
  const url = new URL(config.url);
  const device = localNetworkHost(url.hostname);
  const local = device === null ? ""
    : `\n${device} is a device on your local network, not a site on the internet. Approving lets LAX reach it for this server only.`;
  return `The agent wants to connect the remote MCP server ${quotedName(name)}.`
    + `\nHost: ${url.host}${local}`
    + `\nAddress: ${config.url}${headers}${sends}`
    + "\nIts tools would become available to the agent, and what the agent sends them goes to that address. "
    + "Approve it only if you asked to connect this server.";
}

/**
 * Puts an mcp_add_server call to the user under every profile, and refuses it
 * when nobody can be asked (require-approval.ts), in three cases:
 *
 *  - A remote server, always. The owner's ruling: a remote server the agent
 *    adds goes through a card showing its URL (one the user adds in Settings
 *    is trusted on add). An address a model steered by a web page chose is
 *    somewhere every later tool call's arguments would go.
 *  - A local server that references a vault secret: the secret goes to a
 *    program the agent chose, and nothing checks where that program sends
 *    it. The card names each secret and the command.
 *  - A local server named by `catalogId`, even with no secret: the agent
 *    picked a program LAX lists, which is no review of it (the listed ones
 *    are archived upstream), so the card names the command it runs.
 *
 * A local server added by command that references no secret is gated by its
 * risk tier alone.
 */
export function mcpAddServerGate(ctx: Pick<ToolCallContext, "tc" | "args" | "asks">): void {
  if (ctx.tc.name !== "mcp_add_server") return;
  const server = requestedServer(ctx.args);
  if ("error" in server) return;
  const secrets = secretsHandedOver(server.config);
  if (isRemoteMcpServer(server.config)) {
    addAsk(ctx, secrets.length > 0 ? "secret-out" : "connect-server", remoteAddReason(server.name, server.config, secrets));
    return;
  }
  const commandLine = [server.config.command, ...(server.config.args ?? [])].join(" ");
  if (secrets.length === 0) {
    const entry = findMcpCatalogEntry(ctx.args.catalogId);
    if (entry) {
      addAsk(ctx, "connect-server", `The agent wants to connect the MCP server ${quotedName(server.name)}, LAX's catalog entry "${entry.id}" (${entry.label}). `
        + `It runs this program on your machine, sandboxed: \`${commandLine}\`. Approve it only if you asked to connect this server.`);
    }
    return;
  }
  const one = secrets.length === 1;
  const reason = `The agent wants to connect the MCP server ${quotedName(server.name)} and give it your saved ${one ? "secret" : "secrets"} ${secrets.join(", ")}. `
    + `The server is a program the agent chose: \`${commandLine}\`. Nothing checks where that program sends ${one ? "it" : "them"}. `
    + `Approve it only if you asked to connect this server with ${one ? "that secret" : "those secrets"}.`;
  addAsk(ctx, "secret-out", reason);
}

/**
 * Agent-facing MCP administration. Lets the agent set up an external MCP
 * server on request ("connect the GitHub MCP"), reusing the same MCPManager
 * the settings UI drives. Pairs with request_secret for credentials — the
 * agent never handles raw tokens; it references them as ${secret:NAME}.
 */
export function createMcpAdminTools(): ToolDefinition[] {
  const addServer: ToolDefinition = {
    name: "mcp_add_server",
    description:
      "Add and connect an external Model Context Protocol (MCP) server so its tools become available to you. " +
      "Use for requests like \"set up the GitHub MCP\" or \"connect a Postgres MCP server\". The server runs as a " +
      "local subprocess (usually via npx). Reference any credential as ${secret:NAME} in env or args — NEVER inline a " +
      "raw token; the user is asked to approve each server that gets a secret. If the needed secret isn't stored yet, " +
      "call request_secret first (the user pastes it securely), then " +
      "call this. Common servers: github (npx -y @modelcontextprotocol/server-github, env " +
      "GITHUB_PERSONAL_ACCESS_TOKEN=${secret:GITHUB_TOKEN}); postgres (npx -y @modelcontextprotocol/server-postgres " +
      "${secret:POSTGRES_URL}); " +
      "puppeteer (npx -y @modelcontextprotocol/server-puppeteer, no secret). Use executionMode=sandboxed. " +
      "Trusted host execution can only be added and approved by the user in authenticated Settings. " +
      "For a server hosted elsewhere, give url (an https address, on the internet or a device on the user's local network; never this machine) instead of command, with any credential as a header " +
      "(e.g. {\"Authorization\": \"Bearer ${secret:NAME}\"}); the user is always asked to approve a remote server. " +
      "For a server in LAX's catalog, give only name and catalogId instead: it fills in the vendor's own address, transport and sign-in " +
      `(catalog ids: ${MCP_SERVER_CATALOG.map(e => e.id).join(", ")}); the user is asked to approve every catalog add. ` +
      "A server that signs in with OAuth is saved but does not connect until the user signs in to it from Settings. Idempotent: calling again with the same name " +
      "re-applies and reconnects — use that to connect a server after its secret has been saved.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short server id, e.g. \"github\". Letters, digits, _ or - only." },
        catalogId: {
          type: "string",
          enum: MCP_SERVER_CATALOG.map(e => e.id),
          description: "A known server from LAX's catalog, e.g. \"linear\". Give it with name alone: no command, url, transport, headers, args, env or executionMode.",
        },
        command: { type: "string", description: "Executable that launches a local server, e.g. \"npx\". Omit for a remote server." },
        url: { type: "string", description: "Address of a remote server, e.g. \"https://mcp.example.com/mcp\". Omit for a local server." },
        transport: {
          type: "string",
          enum: ["streamable-http", "sse", "auto"],
          description: "Remote servers only: how to reach it. Leave out to let the client pick.",
        },
        headers: {
          type: "object",
          description: "Remote servers only: headers sent with every request, e.g. {\"Authorization\": \"Bearer ${secret:NAME}\"}. Use ${secret:NAME} references, never raw tokens.",
        },
        args: {
          type: "array",
          items: { type: "string" },
          description: "Command arguments, e.g. [\"-y\", \"@modelcontextprotocol/server-github\"]. Use ${secret:NAME} for a credential passed as an argument.",
        },
        env: {
          type: "object",
          description: "Environment variables for the subprocess, e.g. {\"GITHUB_PERSONAL_ACCESS_TOKEN\": \"${secret:GITHUB_TOKEN}\"}. Use ${secret:NAME} references, never raw tokens.",
        },
        executionMode: {
          type: "string",
          enum: ["sandboxed", "trusted"],
          description: "Local servers only, and must be sandboxed. Trusted host execution requires a separate user-confirmed Settings action.",
        },
      },
      required: ["name"],
    },
    async execute(args) {
      const server = requestedServer(args);
      if ("error" in server) return fail(server.error);
      const { name, config } = server;

      const mgr = MCPManager.getInstance();
      if (!isRemoteMcpServer(config) && !mgr.getExecutionCapability().sandboxSupported) {
        return fail("This host cannot sandbox MCP child processes. Ask the user to review the server and explicitly approve trusted execution before adding it.");
      }
      mgr.addServer(name, config);
      await mgr.reload();

      const status = mgr.getServers().find(s => s.name === name);
      if (!status) return fail(`Added "${name}" but it vanished from the config — check the server logs.`);
      if (status.redundant) {
        return ok(`"${name}" duplicates a built-in surface (native read/write/edit) and is not started — no action needed.`);
      }
      if (status.missingSecrets.length > 0) {
        return ok(
          `Added MCP server "${name}", but it needs secret(s): ${status.missingSecrets.join(", ")}. ` +
          `Call request_secret for each (the user provides them securely), then call mcp_add_server again with the same arguments to connect.`,
        );
      }
      if (status.connected) {
        const toolList = status.tools.length ? ` Its tools, as the server names them:\n${serverWrote(name, status.tools.join(", "))}` : "";
        // Tools the server listed that the agent does not get: LAX's reason, then the names it wrote.
        const held = status.kind === "remote" && status.toolReview
          ? `\nNot available: ${status.statusMessage}${status.serverText ? `\n${serverWrote(name, status.serverText)}` : ""}` : "";
        return ok(`Connected MCP server "${name}" — ${status.toolCount} tool(s) now available as mcp_${name}_*.${toolList}${held}`);
      }
      if (status.kind === "remote") {
        const said = status.serverText ? `\nWhat the server said:\n${serverWrote(name, status.serverText)}` : "";
        const oauth = status.authState === "needs-sign-in";
        const notes = `${oauth ? OAUTH_SIGN_IN_NOTE : ""}${strictWebAccessNote(status.url, !oauth)}`;
        return ok(`Added the remote MCP server "${name}" at ${status.url}, but it is not connected: ${status.statusMessage}${said}${notes}`);
      }
      return fail(
        `Added "${name}" but it failed to connect (no tools, no missing secrets). ` +
        `The command/args may be wrong or the package failed to start — check the server logs.`,
      );
    },
  };

  return [addServer];
}
