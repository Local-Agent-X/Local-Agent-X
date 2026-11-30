// Signing in to and out of a remote MCP server from Settings → Tools &
// Integrations → MCP Servers. The user starts it, never the agent: every
// route here is the operator's only. The flow is mcp-client/oauth-login.ts;
// the manager reconnects the server when it finishes. Under strict web
// access nothing is allowed on the user's behalf: a sign-in that needs a host
// off the allowlist fails naming it.
import type { RouteHandler } from "../server-context.js";
import { jsonResponse, safeParseBody } from "../server-utils.js";
import { MCPManager } from "../mcp-client/index.js";

const ONLY_THE_USER = "Only the user signs in to an MCP server, from Settings → Tools & Integrations → MCP Servers.";
const STATUS = "/api/mcp/servers/sign-in/status";
/** The POST routes this handler owns; any other method or path is left to mcp-servers.ts (a server may be named sign-in). */
const POSTS = new Set(["/api/mcp/servers/sign-in", "/api/mcp/servers/sign-in/paste", "/api/mcp/servers/sign-out"]);

export const handleMcpSignInRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  const owned = (method === "GET" && url.pathname === STATUS) || (method === "POST" && POSTS.has(url.pathname));
  if (!owned) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  if (role !== "operator") { json(403, { error: ONLY_THE_USER }); return true; }
  const mgr = MCPManager.getInstance(ctx.dataDir);

  if (method === "GET") {
    json(200, mgr.signInStatus(url.searchParams.get("name") ?? "") ?? { status: "none" });
    return true;
  }
  const body = await safeParseBody(req) as { name?: unknown; url?: unknown } | null;
  const name = typeof body?.name === "string" ? body.name : "";
  if (!name) { json(400, { error: "name required" }); return true; }
  const changed = () => ctx.broadcastAll({ type: "settings_changed", settings: { mcpServers: true } });

  if (url.pathname === "/api/mcp/servers/sign-in") {
    const started = await mgr.startSignIn(name);
    if ("error" in started) { json(started.status, { error: started.error }); return true; }
    // Starting may have dropped an old issuer's credentials: open tabs re-read the row.
    changed();
    json(200, started);
    return true;
  }
  if (url.pathname === "/api/mcp/servers/sign-in/paste") {
    const pasted = typeof body?.url === "string" ? body.url : "";
    if (!pasted) { json(400, { error: "Paste the address your browser was sent to" }); return true; }
    const done = await mgr.pasteSignIn(name, pasted);
    if ("error" in done) { json(400, { error: done.error }); return true; }
    changed();
    json(200, { ok: true });
    return true;
  }
  const out = await mgr.signOut(name);
  if (out === "not-found") { json(404, { error: `No remote server named "${name}"` }); return true; }
  changed();
  json(200, { ok: true, name });
  return true;
};
