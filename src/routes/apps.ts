import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { RouteHandler } from "../server-context.js";
import { jsonResponse, safeParseBody } from "../server-utils.js";
import { renderApp } from "../app-renderer/index.js";
import { handleAppDevServerRoutes } from "./app-dev-servers.js";
import { handleAppFileListRoute, handleAppFileReadRoute } from "./apps-files.js";
import { handleAppLiveDataRoutes } from "./app-live-data.js";
import { handleAppHandCopyRoute } from "./apps-hand-copy.js";
import { handleAppMockupRoutes } from "./apps-mockup.js";
import { handleAppRenameRoute } from "./apps-rename.js";
import { listBuiltApps } from "../app-runtime/app-list.js";
import { deriveAppDataCapability } from "../server/app-connector-auth.js";
import { agentAppFramingCsp, AGENT_APP_PERMISSIONS_POLICY } from "../server/app-serving-policy.js";
import { uiOrigins } from "../server/ide-frame-bridge.js";

export const handleAppRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  const appReg = ctx.appRegistry;
  const appPath = url.pathname.replace(/^\/api\/dashboards/, "/api/apps").replace(/^\/dashboards\//, "/apps/");

  if (method === "GET" && appPath === "/api/apps") {
    const port = ctx.config.port || 7007;
    json(200, listBuiltApps({ registry: appReg, port, wsAppsDir: resolve(ctx.config.workspace, "apps") }));
    return true;
  }

  // Serve rendered app HTML (from AppRegistry — LAX-native app definitions)
  const appMatch = url.pathname.match(/^\/(apps|dashboards)\/([a-zA-Z0-9_-]+)\/?$/);
  if (method === "GET" && appMatch) {
    const appId = appMatch[2];
    // Prefer a custom HTML file in workspace/apps/<id>/index.html when
    // present. Agents often register a generic AppRegistry entry AND write
    // a custom themed index.html — the custom file is what the user built
    // and expects to see. Without this check, the editor shows the themed
    // HTML (iframe of the raw file) but the /apps/<id> URL renders the
    // generic component template, and the user sees two different apps.
    const customHtml = resolve(ctx.config.workspace, "apps", appId, "index.html");
    if (existsSync(customHtml)) return false;  // let the static handler serve it

    const def = appReg.get(appId);
    if (!def) {
      // Not a registered app either — fall through so the static-file handler
      // in server.ts can try other paths under /apps/<id>/.
      return false;
    }
    if (def.status === "suspended") { json(403, { error: "App is suspended" }); return true; }
    // Only the agent origin reaches this render (the UI origin redirects /apps
    // there), so the page gets its app-data capability, never the operator
    // token, and the framing policy every agent-origin app is served with.
    const html = renderApp(def, ctx.config.port || 7007, deriveAppDataCapability(ctx.config.authToken, appId));
    res.writeHead(200, {
      "Content-Type": "text/html", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": agentAppFramingCsp(uiOrigins(ctx.config.port || 7007)), "Referrer-Policy": "no-referrer",
      "Permissions-Policy": AGENT_APP_PERMISSIONS_POLICY,
    });
    res.end(html);
    return true;
  }

  if (method === "GET" && appPath.startsWith("/api/apps/") && appPath.split("/").length === 4) {
    const id = appPath.split("/")[3];
    const def = appReg.get(id);
    if (!def) { json(404, { error: "App not found" }); return true; }
    json(200, def); return true;
  }

  if (method === "DELETE" && appPath.startsWith("/api/apps/") && appPath.split("/").length === 4) {
    const id = appPath.split("/")[3];
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) { json(400, { error: "Invalid app id" }); return true; }
    const result = await appReg.delete(id, "user", { workspaceDir: ctx.config.workspace });
    if (!result.deleted) { json(404, { error: result.error || "Not found" }); return true; }
    try { ctx.agentSync.notifyChange(`app-delete:${id}`); } catch {}
    json(200, { ok: true, registry: result.registry, workspace: result.workspace });
    return true;
  }

  // Rename a workspace-only app (apps-rename.ts).
  if (await handleAppRenameRoute(method, appPath, req, json, ctx)) return true;

  // A mockup edited by hand in the preview: what it is, and saving it (apps-mockup.ts).
  if (await handleAppMockupRoutes(method, appPath, req, json, ctx, role)) return true;

  // The page on screen copied so it can be edited by hand (apps-hand-copy.ts).
  if (await handleAppHandCopyRoute(method, appPath, req, json, ctx, role)) return true;

  // An app's dev server: list, stop, restart (app-dev-servers.ts).
  if (await handleAppDevServerRoutes(method, appPath, json, ctx)) return true;

  // App lifecycle
  if (method === "PATCH" && appPath.startsWith("/api/apps/") && appPath.split("/").length === 4) {
    const id = appPath.split("/")[3];
    const body = await safeParseBody(req);
    if (!body) { json(400, { error: "Invalid JSON" }); return true; }
    if (body.status === "suspended") {
      const r = appReg.suspend(id); json(r.success ? 200 : 400, r.success ? { ok: true } : { error: r.error });
    } else if (body.status === "active") {
      const r = appReg.activate(id); json(r.success ? 200 : 400, r.success ? { ok: true } : { error: r.error });
    } else if (body.status === "archived") {
      const r = appReg.archive(id); json(r.success ? 200 : 400, r.success ? { ok: true } : { error: r.error });
    } else {
      json(400, { error: "Invalid status. Use: active, suspended, archived" });
    }
    return true;
  }

  // What an app exchanges with its registry record while it runs: state, events,
  // runtime errors, audit log, consumed actions (app-live-data.ts).
  if (await handleAppLiveDataRoutes(method, appPath, url, req, json, ctx)) return true;

  // Offline bundle — the path is under /api/apps, the narrow scope the broker
  // phone is held to (see broker-transport/device-paths.ts). Returns the app
  // HTML, an inlined asset manifest, and the live state snapshot so the phone can
  // run the app with the desktop unreachable (product flow 5). Built in
  // apps-bundle.ts.
  if (method === "GET" && appPath.match(/^\/api\/apps\/[a-zA-Z0-9_-]+\/bundle$/)) {
    const id = appPath.split("/")[3];
    // A client-only SPA is built to a fresh static dist/ on demand (and rebuilt
    // when the app was updated) so it runs offline on the phone; a full-stack /
    // SSR app that genuinely needs the desktop is blocked with a clear reason
    // rather than shipping a broken offline copy. See apps-bundle-prepare.ts.
    const { prepareOfflineBundle } = await import("./apps-bundle-prepare.js");
    const result = await prepareOfflineBundle(appReg, ctx.config.workspace, id, ctx.config.port || 7007);
    if (result.status === "not_found") { json(404, { error: "App not found" }); return true; }
    if (result.status === "blocked") { json(422, { error: result.reason, offlineCapable: false }); return true; }
    json(200, result.bundle); return true;
  }

  // List files in a workspace app directory (apps-files.ts)
  if (handleAppFileListRoute(method, appPath, json, ctx.config.workspace)) return true;

  // Workspace-ROOT file listing/rename/delete (operates on workspace/ root,
  // distinct from the /api/apps/<id>/files endpoints above). Lazy-imported
  // from workspace-files.ts; mirrors the snapshots lazy-import below.
  const { handleWorkspaceFilesRoutes } = await import("./workspace-files.js");
  if (await handleWorkspaceFilesRoutes(method, url, req, res, json, ctx.config.workspace)) return true;

  // Per-turn snapshot routes — IDE topbar ↺ Revert dropdown.
  const { handleAppSnapshotsRoutes } = await import("./apps-snapshots.js");
  if (await handleAppSnapshotsRoutes(method, appPath, req, res, json, ctx.config.workspace)) return true;

  // Read a single file from a workspace app directory (apps-files.ts)
  if (handleAppFileReadRoute(method, appPath, req, res, json, ctx.config.workspace)) return true;

  return false;
};
