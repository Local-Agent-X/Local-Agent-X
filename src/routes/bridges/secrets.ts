import type { RouteHandler } from "../../server-context.js";
import { jsonResponse, safeParseBody } from "../../server-utils.js";
import { lastBrowserPageUrl } from "../../browser/site-provenance.js";
import { sameSite } from "../../browser/registrable-domain.js";
import { activeIntegrationRegistry } from "../../integrations/registry.js";
import { emailPasswordSecretNames } from "../../tools/email-config.js";
import { helperUsingSecret } from "../../agents/personal-helpers.js";
import { appHeldSecretShapeSources, isAppHeldSecretName } from "../../secrets.js";

/** GET /api/secrets' header naming the app-held shapes (a JSON array of pattern sources); public/js/settings-mcp-catalog.js reads it. */
const APP_HELD_SHAPES_HEADER = "X-Lax-Secrets-App-Held-Shapes";

/** What reads this secret by its name, or undefined. */
function fixedNameUser(name: string): string | undefined {
  const integration = activeIntegrationRegistry()?.list().find((i) => i.installed && i.credentials.some((c) => c.name === name));
  if (integration) return `the ${integration.name} integration's key`;
  if (emailPasswordSecretNames().includes(name)) return "the email password";
  const helper = helperUsingSecret(name);
  if (helper) return `a key ${helper}`;
  return undefined;
}

function safeProtocol(url: string): string {
  try { return new URL(url).protocol; } catch { return ""; }
}

type RouteArgs = Parameters<RouteHandler>;

/** PATCH /api/secrets/<name>: a secret's details (service, account, login
 *  page, notes), never its value, so Settings can change them without the
 *  password being typed again. */
async function updateSecretDetails(name: string, req: RouteArgs[2], ctx: RouteArgs[4], json: (status: number, data: unknown) => void): Promise<void> {
  if (!/^[A-Z0-9_]{1,64}$/i.test(name)) { json(400, { error: "Invalid secret name" }); return; }
  const existing = ctx.secretsStore.get(name);
  if (existing === undefined) { json(404, { error: "Not found" }); return; }
  const body = await safeParseBody(req) as { service?: string; account?: string; url?: string; notes?: string };
  // A login URL binds the secret to that site (the fill goes nowhere else),
  // so it must name one: an address that has no web origin would be stored
  // and still leave the fill refusing.
  const loginPage = body.url === undefined ? undefined : body.url.trim();
  if (loginPage !== undefined && !/^https?:$/.test(safeProtocol(loginPage))) {
    json(400, { error: "The login URL must be a web address starting with https://" }); return;
  }
  ctx.secretsStore.set(name, existing, {
    service: body.service,
    account: body.account,
    url: loginPage,
    notes: body.notes,
  });
  ctx.broadcastAll({ type: "settings_changed", settings: { secrets: true } });
  json(200, { ok: true, name });
}

export const handleSecretsRoutes: RouteHandler = async (method, url, req, res, ctx, _role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  if (method === "GET" && url.pathname === "/api/secrets") {
    // Live entries returned at the array root for backward compatibility
    // with the existing UI shape. Quarantined entries (failed to decrypt
    // — see secrets.ts:load) are surfaced via response headers so newer
    // UIs can render a "needs attention" banner without breaking older
    // ones that expect a plain array.
    const quarantined = ctx.secretsStore.listQuarantined();
    if (quarantined.length > 0) {
      res.setHeader("X-Lax-Secrets-Quarantined-Count", String(quarantined.length));
      res.setHeader("X-Lax-Secrets-Quarantined-Names", quarantined.map(q => q.name).join(","));
    }
    // The app's own entries (an MCP server's sign-in) too: this is the user's view, and only the user's (rbac.ts).
    // Their shapes go with them, so a page can tell such a name apart, a new one included, before it posts it.
    res.setHeader(APP_HELD_SHAPES_HEADER, JSON.stringify(appHeldSecretShapeSources()));
    json(200, [...ctx.secretsStore.list(), ...ctx.secretsStore.appHeldVault().list()]); return true;
  }
  // Dedicated read for the quarantine list — UI uses this to render the
  // "these failed to decrypt" section with full metadata.
  if (method === "GET" && url.pathname === "/api/secrets/quarantined") {
    json(200, ctx.secretsStore.listQuarantined()); return true;
  }
  if (method === "POST" && url.pathname === "/api/secrets") {
    const body = await safeParseBody(req) as { name?: string; value?: string; service?: string; account?: string; url?: string; notes?: string };
    const name = body.name?.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
    if (!name || !body.value) { json(400, { error: "name and value are required" }); return true; }
    if (isAppHeldSecretName(name)) { json(400, { error: `${name} is a name Local Agent X keeps for its own sign-ins; pick another` }); return true; }
    ctx.secretsStore.set(name, body.value, {
      service: body.service,
      account: body.account,
      url: body.url,
      notes: body.notes,
    });
    ctx.broadcastAll({ type: "settings_changed", settings: { secrets: true, plugins: true } });
    json(200, { ok: true, name }); return true;
  }
  if (method === "PATCH" && url.pathname.startsWith("/api/secrets/")) {
    await updateSecretDetails(decodeURIComponent(url.pathname.split("/").pop()!), req, ctx, json);
    return true;
  }
  // Rename a secret in place: the value, its site and the destinations it was
  // approved for go with it. A name something reads by that name (an installed
  // integration's credential, the email password) is refused: renaming it would
  // quietly disconnect that service.
  if (method === "POST" && /^\/api\/secrets\/[^/]+\/rename$/.test(url.pathname)) {
    const from = decodeURIComponent(url.pathname.split("/")[3]);
    const body = await safeParseBody(req) as { to?: unknown } | null;
    const to = typeof body?.to === "string" ? body.to.trim().toUpperCase().replace(/[^A-Z0-9_]/g, "_") : "";
    if (!/^[A-Z0-9_]{1,64}$/i.test(from) || !/^[A-Z0-9_]{1,64}$/.test(to)) { json(400, { error: "A secret's name is 1 to 64 letters, digits or _" }); return true; }
    if (to === from) { json(400, { error: "That is already its name" }); return true; }
    const usedBy = fixedNameUser(from);
    if (usedBy) { json(409, { error: `${from} is ${usedBy}, which finds it by this name; it keeps its name` }); return true; }
    try {
      ctx.secretsStore.rename(from, to);
    } catch (e) {
      json(ctx.secretsStore.has(from) ? 409 : 404, { error: (e as Error).message }); return true;
    }
    ctx.broadcastAll({ type: "settings_changed", settings: { secrets: true, plugins: true } });
    json(200, { ok: true, name: to }); return true;
  }
  // Reveal the decrypted value for ONE secret. Same auth-token gate as every
  // other loopback route. Never exports. Never logged. Caller is the user's
  // browser session that already has the token — this is only a convenience
  // read so the user can copy/paste creds they asked the agent to generate.
  if (method === "GET" && url.pathname.match(/^\/api\/secrets\/[^/]+\/reveal$/)) {
    const name = decodeURIComponent(url.pathname.split("/")[3]);
    if (!/^[A-Z0-9_]{1,64}$/i.test(name)) { json(400, { error: "Invalid secret name" }); return true; }
    const value = ctx.secretsStore.get(name);
    if (value === undefined) { json(404, { error: "Not found" }); return true; }
    json(200, { name, value }); return true;
  }
  // Approve a specific {secret, destination} pair: the same record every
  // emitter's gate reads (SecretsStore.destinationDecision, ADR 0005), so a
  // fill, an http_request or a connector at that origin no longer asks.
  // Approvals persist in the vault entry and survive restarts.
  if (method === "POST" && url.pathname.match(/^\/api\/secrets\/[^/]+\/approve-origin$/)) {
    const name = decodeURIComponent(url.pathname.split("/")[3]);
    if (!/^[A-Z0-9_]{1,64}$/i.test(name)) { json(400, { error: "Invalid secret name" }); return true; }
    const body = await safeParseBody(req) as { origin?: string; sessionId?: string };
    const originRaw = (body.origin || "").trim();
    if (!originRaw) { json(400, { error: "origin is required" }); return true; }
    // Normalize to canonical origin form (scheme://host[:port]); reject anything we can't parse.
    let origin: string;
    try { origin = new URL(originRaw).origin; } catch { json(400, { error: "origin must be a full URL" }); return true; }
    const ok = ctx.secretsStore.approveDestination(name, origin);
    if (!ok) { json(404, { error: "Secret not found" }); return true; }
    // From the secret card (it sends the chat): the page the agent's browser is
    // on right now is where this login is about to be filled. When it is
    // another page of the same site (Twilio signs in at login.twilio.com for a
    // login saved on www.twilio.com), approve it too, so the user who just
    // saved the login is not asked again for it. Another site never is.
    const page = typeof body.sessionId === "string" ? lastBrowserPageUrl(body.sessionId) : "";
    const pageOrigin = page && sameSite(page, origin) ? new URL(page).origin : null;
    if (pageOrigin && pageOrigin !== origin) ctx.secretsStore.approveDestination(name, pageOrigin);
    ctx.broadcastAll({ type: "settings_changed", settings: { secrets: true } });
    json(200, { ok: true, name, origin, ...(pageOrigin && pageOrigin !== origin ? { alsoApproved: pageOrigin } : {}) }); return true;
  }
  // Revoke a previously-granted destination approval.
  if (method === "DELETE" && url.pathname.match(/^\/api\/secrets\/[^/]+\/approvals\/.+$/)) {
    const parts = url.pathname.split("/");
    const name = decodeURIComponent(parts[3]);
    const origin = decodeURIComponent(parts.slice(5).join("/"));
    if (!/^[A-Z0-9_]{1,64}$/i.test(name)) { json(400, { error: "Invalid secret name" }); return true; }
    const removed = ctx.secretsStore.revokeDestinationApproval(name, origin);
    json(200, { ok: true, removed }); return true;
  }
  if (method === "DELETE" && url.pathname.startsWith("/api/secrets/")) {
    const name = decodeURIComponent(url.pathname.split("/").pop()!);
    if (!/^[A-Z0-9_]{1,64}$/i.test(name)) { json(400, { error: "Invalid secret name" }); return true; }
    const deleted = isAppHeldSecretName(name) ? ctx.secretsStore.appHeldVault().delete(name) : ctx.secretsStore.delete(name);
    if (deleted) ctx.broadcastAll({ type: "settings_changed", settings: { secrets: true, plugins: true } });
    json(200, { ok: true, deleted }); return true;
  }

  return false;
};
