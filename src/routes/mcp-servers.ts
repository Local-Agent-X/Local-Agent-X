import { timingSafeEqual } from "node:crypto";
import type { RouteHandler } from "../server-context.js";
import { jsonResponse, safeParseBody } from "../server-utils.js";
import { MCPManager } from "../mcp-client/index.js";
import { isMcpServerName, type MCPServerConfig, type MCPSignedManifest, type MCPStdioServerConfig } from "../mcp-client/types.js";
import { parseRemoteMcpServer } from "../mcp-client/remote-config.js";
import { forgetPeerToken } from "../mcp-client/peer-pairing.js";
import { MCP_SERVER_CATALOG, findMcpCatalogEntry, mcpCatalogAddInput } from "../mcp-client/catalog.js";
import { strictWebAccessRefusedHost } from "../security/layer/index.js";
import { getRuntimeConfig } from "../config.js";
import { handleMcpSignInRoutes } from "./mcp-sign-in.js";

function hasOperatorToken(req: import("node:http").IncomingMessage): boolean {
  const expected = getRuntimeConfig().authToken;
  const header = req.headers.authorization || "";
  const provided = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!expected || provided.length !== expected.length) return false;
  try { return timingSafeEqual(Buffer.from(provided), Buffer.from(expected)); } catch { return false; }
}

interface AddServerBody {
  name?: string; command?: string; args?: unknown; env?: unknown; executionMode?: unknown; manifest?: unknown;
  url?: unknown; transport?: unknown; headers?: unknown; auth?: unknown; catalogId?: unknown;
  /** A paired Agent X's fields: refused here (serverConfigFromBody). */
  peer?: unknown; tlsPin?: unknown;
}

const CATALOG_FILLED_FIELDS = ["command", "args", "env", "executionMode", "manifest", "url", "transport", "headers", "auth"] as const;

/**
 * A Settings add of a catalog entry (`catalogId`) as the add by hand of it:
 * the fields catalog.ts gives for it, so the page never writes a server's
 * address, sign-in or token header itself, and both adds store the same entry.
 */
function bodyFromCatalog(body: AddServerBody): AddServerBody | { status: number; error: string } {
  if (body.catalogId === undefined) return body;
  const given = CATALOG_FILLED_FIELDS.filter(key => body[key] !== undefined);
  if (given.length > 0) return { status: 400, error: `catalogId fills in the server's details itself; give only name and catalogId, not ${given.join(", ")}` };
  const entry = findMcpCatalogEntry(body.catalogId);
  if (!entry) return { status: 400, error: `No MCP catalog entry "${String(body.catalogId)}"` };
  return { name: body.name, ...mcpCatalogAddInput(entry) };
}

/**
 * Under strict web access, each catalog entry's hosts (its address's, and the
 * ones its sign-in is known to reach) that the policy does not allow, by entry
 * id; empty when every host is reachable. Shown so the user can allow them;
 * never allowed on their behalf.
 */
function catalogHostsToAllow(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const entry of MCP_SERVER_CATALOG) {
    if (entry.kind !== "remote") continue;
    const hosts = [...entry.hosts, ...(entry.signInHosts ?? [])].filter(host => strictWebAccessRefusedHost(`https://${host}/`) !== null);
    if (hosts.length > 0) out[entry.id] = hosts;
  }
  return out;
}

/**
 * The entry a Settings add stores: a local server (`command`) or a remote one
 * (`url`). A remote server the user adds here is trusted on add (the owner's
 * ruling): it is stamped `operator` and goes in with no further approval,
 * where the agent's mcp_add_server always puts one to the user.
 */
function serverConfigFromBody(body: AddServerBody, sandboxSupported: boolean): { config: MCPServerConfig } | { status: number; error: string } {
  const command = typeof body.command === "string" ? body.command.trim() : "";
  const hasUrl = typeof body.url === "string" && body.url.trim() !== "";
  if (hasUrl && command) return { status: 400, error: "Give either a command (local server) or a url (remote server), not both" };
  // A paired Agent X's entry is written by pairing alone, which checks its
  // address is on the home network (Q1) and keeps its key: never by an add here.
  if (body.peer !== undefined || body.tlsPin !== undefined) {
    return { status: 400, error: "Another Agent X is added by pairing the two machines in Settings, not as an MCP server" };
  }
  if (hasUrl) {
    const remote = parseRemoteMcpServer(body, "operator");
    return "error" in remote ? { status: 400, error: remote.error } : remote;
  }
  if (!command) return { status: 400, error: "Command is required for a local server, or a url for a remote one" };
  if (body.executionMode !== "sandboxed" && body.executionMode !== "trusted") {
    return { status: 400, error: "executionMode must be sandboxed or trusted" };
  }
  if (body.executionMode === "sandboxed" && !sandboxSupported) {
    return { status: 409, error: "MCP child sandboxing is unavailable on this platform. Choose trusted only after reviewing the server code." };
  }
  const args = Array.isArray(body.args) ? body.args.filter(a => typeof a === "string") as string[] : [];
  const env: Record<string, string> = {};
  if (body.env && typeof body.env === "object") {
    for (const [k, v] of Object.entries(body.env as Record<string, unknown>)) {
      if (typeof v === "string" && k.trim()) env[k.trim()] = v;
    }
  }
  const config: MCPStdioServerConfig = { command, args, disabled: false, executionMode: body.executionMode };
  if (Object.keys(env).length > 0) config.env = env;
  if (body.manifest !== undefined) {
    if (!body.manifest || typeof body.manifest !== "object" || Array.isArray(body.manifest)) {
      return { status: 400, error: "manifest must be a signed MCP manifest object" };
    }
    config.manifest = body.manifest as MCPSignedManifest;
  }
  return { config };
}

/**
 * POST /api/mcp/servers/accept-tools. A remote server's new or changed tools
 * reach the agent only once the user accepts them here (mcp-client/tool-pin.ts),
 * naming the listing they reviewed. The agent may not accept its own way to
 * new tools, so only the operator's Settings action does.
 */
async function acceptToolsRoute(
  req: import("node:http").IncomingMessage, role: string, mgr: MCPManager,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (role !== "operator") {
    return { status: 403, body: { error: "A remote MCP server's changed tools are accepted by the user, in Settings → Tools & Integrations → MCP Servers." } };
  }
  const body = await safeParseBody(req) as { name?: unknown; listing?: unknown } | null;
  if (body === null || typeof body.name !== "string" || typeof body.listing !== "string") return { status: 400, body: { error: "name and listing are required" } };
  const outcome = mgr.acceptServerTools(body.name, body.listing);
  if (outcome === "not-found") return { status: 404, body: { error: `No connected server "${body.name}" has tools waiting for review` } };
  if (outcome === "stale") return { status: 409, body: { error: `"${body.name}" changed its tools again since you reviewed them; review the new list` } };
  return { status: 200, body: { ok: true, name: body.name } };
}

/**
 * MCP server management — backs the "MCP Servers" card in the Tools &
 * Integrations settings tab. Reads/writes ~/.lax/mcp.json via the MCPManager
 * singleton (same instance bootstrap-tools connected at boot), then reloads so
 * config changes apply to the live tool surface without a restart.
 *
 * This is the CLIENT side (LAX consuming external MCP servers). The internal
 * bridge endpoints (/api/mcp/tools, /api/mcp/call) live in routes/mcp.ts.
 */
export const handleMcpServerRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  // The servers LAX knows by name (mcp-client/catalog.ts), for the add form,
  // with the hosts strict web access would have to allow for each.
  if (method === "GET" && url.pathname === "/api/mcp/catalog") {
    jsonResponse(res, 200, { entries: MCP_SERVER_CATALOG, hostsToAllow: catalogHostsToAllow() }, req);
    return true;
  }
  if (!url.pathname.startsWith("/api/mcp/servers")) return false;
  // Signing in to a remote server and out of it: the user's own, from Settings.
  if (await handleMcpSignInRoutes(method, url, req, res, ctx, role)) return true;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  const mgr = MCPManager.getInstance(ctx.dataDir);

  if (method === "GET" && url.pathname === "/api/mcp/servers") {
    json(200, { servers: mgr.getServers(), execution: mgr.getExecutionCapability() });
    return true;
  }

  if (method === "POST" && url.pathname === "/api/mcp/servers") {
    const raw = await safeParseBody(req) as AddServerBody | null;
    if (raw === null) { json(400, { error: "Invalid JSON" }); return true; }
    const name = (raw.name || "").trim();
    if (!isMcpServerName(name)) { json(400, { error: "Server name must be 1-64 chars: letters, digits, _ or -" }); return true; }
    const body = bodyFromCatalog(raw);
    if ("error" in body) { json(body.status, { error: body.error }); return true; }
    const parsed = serverConfigFromBody(body, mgr.getExecutionCapability().sandboxSupported);
    if ("error" in parsed) { json(parsed.status, { error: parsed.error }); return true; }
    if (mgr.getServers().some(s => s.name === name)) { json(409, { error: `A server named "${name}" already exists` }); return true; }

    mgr.addServer(name, parsed.config);
    await mgr.reload();
    ctx.broadcastAll({ type: "settings_changed", settings: { mcpServers: true } });
    json(200, { ok: true, name });
    return true;
  }

  if (method === "POST" && url.pathname === "/api/mcp/servers/toggle") {
    const body = await safeParseBody(req) as { name?: string; disabled?: boolean } | null;
    if (body === null || !body.name) { json(400, { error: "name required" }); return true; }
    if (!mgr.setServerDisabled(body.name, !!body.disabled)) { json(404, { error: "Server not found" }); return true; }
    await mgr.reload();
    json(200, { ok: true, name: body.name, disabled: !!body.disabled });
    return true;
  }

  if (method === "POST" && url.pathname === "/api/mcp/servers/trust") {
    if (!hasOperatorToken(req)) { json(403, { error: "Trusted MCP approval requires an authenticated Settings action" }); return true; }
    const body = await safeParseBody(req) as { name?: string; approved?: boolean } | null;
    if (body === null || !body.name || typeof body.approved !== "boolean") { json(400, { error: "name and approved are required" }); return true; }
    if (!mgr.setServerLocalTrust(body.name, body.approved)) { json(404, { error: "Trusted MCP server not found" }); return true; }
    await mgr.reload();
    ctx.broadcastAll({ type: "settings_changed", settings: { mcpServers: true } });
    json(200, { ok: true, name: body.name, approved: body.approved });
    return true;
  }

  if (method === "POST" && url.pathname === "/api/mcp/servers/accept-tools") {
    const r = await acceptToolsRoute(req, role, mgr);
    if (r.status === 200) ctx.broadcastAll({ type: "settings_changed", settings: { mcpServers: true } });
    json(r.status, r.body);
    return true;
  }

  if (method === "POST" && url.pathname === "/api/mcp/servers/test") {
    const body = await safeParseBody(req) as { name?: string } | null;
    if (body === null || !body.name) { json(400, { error: "name required" }); return true; }
    json(200, await mgr.testServer(body.name));
    return true;
  }

  if (method === "DELETE" && url.pathname.startsWith("/api/mcp/servers/")) {
    const name = decodeURIComponent(url.pathname.slice("/api/mcp/servers/".length));
    if (!isMcpServerName(name)) { json(400, { error: "Invalid server name" }); return true; }
    // A paired Agent X's token goes with its entry.
    const row = mgr.getServers().find(s => s.name === name);
    if (row?.kind === "remote" && row.peer) forgetPeerToken(name, row.peer.tlsPin);
    mgr.removeServer(name);
    await mgr.reload();
    json(200, { ok: true, deleted: name });
    return true;
  }

  return false;
};
