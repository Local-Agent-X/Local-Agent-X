// Signing in to a sign-in integration (Google) from Settings: start the sign-in
// and hand back the address to open in the browser, then report how it went.
// The flow itself is integrations/oauth-signin.ts; this route only checks who
// may start one and allows the service's hosts.
import type { RouteHandler } from "../../server-context.js";
import { jsonResponse, safeParseBody } from "../../server-utils.js";
import { signInStatus, startSignIn } from "../../integrations/oauth-signin.js";
import { apiHostOf } from "./integration-install.js";
import { clientIdShapeFor } from "../../integrations/public-client-ids.js";

export const handleIntegrationSignInRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  if (method === "POST" && url.pathname === "/api/integrations/signin") {
    // A sign-in ties an account to LAX, and may store the app it goes
    // through: the user's to start, never an agent's.
    if (role === "agent") { json(403, { error: "Only the user can sign in to a service" }); return true; }
    const body = await safeParseBody(req) as { id?: unknown; options?: unknown; clientId?: unknown; clientSecret?: unknown } | null;
    const config = typeof body?.id === "string" ? ctx.integrations.get(body.id) : undefined;
    if (!config || !config.builtin || config.auth?.type !== "oauth") { json(404, { error: "No such sign-in" }); return true; }
    const auth = config.auth;
    const options = Array.isArray(body?.options) ? body.options.filter((o): o is string => typeof o === "string") : [];
    // The user's own app: its ID, with its secret when the service's apps
    // have one (both halves, or neither).
    const clientId = typeof body?.clientId === "string" ? body.clientId.trim() : "";
    const clientSecret = typeof body?.clientSecret === "string" ? body.clientSecret.trim() : "";
    if (auth.clientSecret && Boolean(clientId) !== Boolean(clientSecret)) { json(400, { error: "Paste both the client ID and the client secret of your own app" }); return true; }
    // A client ID that is not one (a username typed into the box) would be
    // saved as a secret and refused wherever it appears; say so instead.
    const shape = clientIdShapeFor(auth.clientId);
    if (clientId && shape && !shape.pattern.test(clientId)) { json(400, { error: `That is not a ${config.name} client ID: it should be ${shape.looksLike}` }); return true; }
    if (clientId) ctx.secretsStore.set(auth.clientId, clientId, config.name);
    if (clientId && auth.clientSecret) ctx.secretsStore.set(auth.clientSecret, clientSecret, config.name);
    // The token server and the API are where LAX itself will call (and the
    // host it reads who signed in from, when that is another one: eBay's);
    // the browser, not LAX, goes to the authorize page.
    const accountUrl = auth.account?.path.startsWith("https://") ? auth.account.path : "";
    const hosts = [auth.tokenUrl, config.baseUrl, auth.revokeUrl ?? "", accountUrl].map(apiHostOf).filter((h): h is string => !!h);
    for (const host of new Set(hosts)) ctx.security.egress.allow(host);
    ctx.broadcastAll({ type: "settings_changed", settings: { egress: ctx.security.egress.snapshot() } });
    const started = await startSignIn(config, options, ctx.secretsStore, ctx.integrations);
    json("error" in started ? 400 : 200, started);
    return true;
  }

  if (method === "GET" && url.pathname === "/api/integrations/signin/status") {
    const id = url.searchParams.get("id") ?? "";
    json(200, signInStatus(id) ?? { status: "none" });
    return true;
  }

  return false;
};
