/**
 * The routes an app and its registry record exchange data over while the app is
 * in use: component state, events, runtime errors, the audit log and consumed
 * actions. Called from handleAppRoutes (apps.ts).
 */
import type { IncomingMessage } from "node:http";
import { parseStateChanges, withValueVersions } from "../app-runtime/index.js";
import { parseStateUpdate } from "../broker-transport/vendor/index.js";
import type { ServerContext } from "../server-context.js";
import { parseBodyAsSent, safeParseBody } from "../server-utils.js";

export async function handleAppLiveDataRoutes(
  method: string,
  appPath: string,
  url: URL,
  req: IncomingMessage,
  json: (status: number, data: unknown) => void,
  ctx: ServerContext,
): Promise<boolean> {
  const appReg = ctx.appRegistry;

  // App state
  if (method === "GET" && appPath.match(/^\/api\/apps\/[^/]+\/state$/)) {
    const id = appPath.split("/")[3];
    const state = appReg.getState(id);
    if (!state) { json(404, { error: "App not found" }); return true; }
    json(200, withValueVersions(state)); return true;
  }

  // Changes made on another device's copy, each naming the versions it was based on; one
  // based on an old version is refused and the current value returned. A path of its own:
  // a desktop from before it answers 404, where POST /state would ignore the versions and
  // write. That one stays the write that names none.
  if (method === "POST" && appPath.match(/^\/api\/apps\/[^/]+\/state\/changes$/)) {
    const id = appPath.split("/")[3];
    const parsed = parseStateChanges(await parseBodyAsSent(req));
    if ("error" in parsed) { json(400, { error: parsed.error }); return true; }
    const outcome = appReg.applyStateChanges(id, parsed.changes);
    if ("error" in outcome) { json(outcome.rateLimited ? 429 : 404, { error: outcome.error }); return true; }
    if (outcome.results.some((r) => r.status === "applied")) ctx.broadcastAll({ type: "app:state", appId: id });
    json(200, outcome); return true;
  }

  if (method === "POST" && appPath.match(/^\/api\/apps\/[^/]+\/state$/)) {
    const id = appPath.split("/")[3];
    const body = await safeParseBody(req);
    if (!body) { json(400, { error: "Invalid JSON" }); return true; }
    // A phone replaying its offline action queue tags each merge with its actionId so
    // a re-sent action is applied exactly once (the vendored apps.ts owns the body shape).
    const update = parseStateUpdate(body);
    if (!update) { json(400, { error: "Invalid JSON" }); return true; }
    const updated = appReg.updateComponentValues(id, update.values, "user", update.actionId);
    if (updated.error) { json(updated.state ? 429 : 404, { error: updated.error }); return true; }
    if (!updated.duplicate) ctx.broadcastAll({ type: "app:state", appId: id });
    json(200, { ok: true, duplicate: updated.duplicate === true }); return true;
  }

  // Phone-side render-verify ingress: the capture core injected into tunneled
  // app HTML (error-pipe-inject.ts) posts runtime errors here; they feed the
  // same gate as the desktop preview's WS pipe. No-ops when no live op
  // touched this app.
  if (method === "POST" && appPath.match(/^\/api\/apps\/[a-zA-Z0-9_-]+\/runtime-error$/)) {
    const id = appPath.split("/")[3];
    const body = await safeParseBody(req);
    if (!body) { json(400, { error: "Invalid JSON" }); return true; }
    const { handleAppRuntimeError } = await import("../chat-ws/ide-runtime-error.js");
    await handleAppRuntimeError(id, body);
    json(200, { ok: true }); return true;
  }

  // App events
  if (method === "POST" && appPath.match(/^\/api\/apps\/[^/]+\/events$/)) {
    const id = appPath.split("/")[3];
    const body = await safeParseBody(req);
    if (!body) { json(400, { error: "Invalid JSON" }); return true; }
    const result = appReg.pushEvent(id, {
      appId: id, type: (body.type as string) || "unknown",
      sourceComponent: body.sourceComponent as string | undefined, data: body.data,
    });
    if (result.error) { json(429, { error: result.error }); return true; }
    ctx.broadcastAll({ type: "app:event", appId: id, event: result.event });
    json(200, result.event); return true;
  }

  if (method === "GET" && appPath.match(/^\/api\/apps\/[^/]+\/events$/)) {
    const id = appPath.split("/")[3];
    const since = url.searchParams.get("since") ? parseInt(url.searchParams.get("since")!, 10) : undefined;
    json(200, appReg.getEvents(id, since)); return true;
  }

  // App audit log
  if (method === "GET" && appPath.match(/^\/api\/apps\/[^/]+\/audit$/)) {
    const id = appPath.split("/")[3];
    const limit = Math.min(parseInt(url.searchParams.get("limit") || "50", 10), 200);
    json(200, appReg.getAuditLog(id, limit)); return true;
  }

  // Consume actions
  if (method === "POST" && appPath.match(/^\/api\/apps\/[^/]+\/actions\/consume$/)) {
    const id = appPath.split("/")[3];
    const body = await safeParseBody(req);
    if (!body || !Array.isArray(body.actionIds)) { json(400, { error: "actionIds array required" }); return true; }
    appReg.consumeActions(id, body.actionIds);
    json(200, { ok: true }); return true;
  }

  return false;
}
