import { randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isMockupPage } from "../app-runtime/mockup-document.js";
import { jsonResponse } from "../server-utils.js";
import { staticBuildDistDir } from "../tools/app-run-target.js";
import { ensureDevServerRunning, readDevServerRecord, registerDevServer, listDevServerRecords } from "../tools/dev-server.js";
import { isPortBound } from "../tools/port-holders.js";
import { registerFrameworkDevServerFromDisk } from "../canonical-loop/public/build-adapters.js";
import { deriveConnectorCapability } from "./app-connector-auth.js";
import { APP_CONTENT_TYPES, mockupPageHtmlHeaders, workspaceAppHtmlHeaders, connectorBootstrapScript, resolveAppStaticFile } from "./app-serving-policy.js";
import { answerLiveReloadPoll, decideFrontendServe, proxyFrontendDevServer } from "./dev-server-proxy.js";
import { phoneErrorPipeScript } from "./error-pipe-inject.js";
import { ideFrameBridgeScript, uiOrigins } from "./ide-frame-bridge.js";
import { DOOR_HEADER } from "../web-door/forward.js";
import { cameThroughPhoneTunnel } from "../broker-transport/phone-tunnel-marker.js";
import { appChatClientScript } from "./app-chat-inject.js";
import { sendTagged } from "./tagged-response.js";
import { sendUnplayable, unplayable } from "./byte-range.js";
import type { LAXConfig } from "../types.js";
import { selfPort } from "../security/layer/loopback-grant.js";

export interface AppServingDeps {
  ensureDevServerRunning: typeof ensureDevServerRunning;
  readDevServerRecord: typeof readDevServerRecord;
  proxyFrontendDevServer: typeof proxyFrontendDevServer;
  /** Self-heal: register+start a framework app's dev server on open when it has
   *  no record. No-op for static apps. */
  ensureFrameworkRegistered: (appId: string, appDir: string, laxPort: number) => void;
}

const DEFAULT_DEPS: AppServingDeps = {
  ensureDevServerRunning,
  readDevServerRecord,
  proxyFrontendDevServer,
  ensureFrameworkRegistered: (appId, appDir, laxPort) => {
    registerFrameworkDevServerFromDisk(appDir, appId, laxPort, {
      registerDevServer,
      listDevServerRecords,
      portBound: isPortBound,
    });
  },
};

export function serveWorkspaceApp(
  method: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  config: LAXConfig,
  publicDir: string,
  deps: AppServingDeps = DEFAULT_DEPS,
): boolean {
  if (method !== "GET" || !url.pathname.startsWith("/apps/")) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  const appId = url.pathname.split("/")[2];
  const workspace = resolve(config.workspace);
  const distDir = appId ? staticBuildDistDir(join(workspace, "apps", appId)) : null;

  if (!distDir) {
    let frontend = appId ? deps.readDevServerRecord(appId) : null;
    // Self-heal: a framework app with no dev-server record would otherwise fall
    // through to static-serving its Vite shell (which ships raw /src/main.tsx the
    // browser can't run = blank page). Detect the framework on disk and
    // register+start its dev server on open, so the preview works regardless of
    // whether the build ever registered it (e.g. a P-1-terminated build). No-op
    // for genuinely static apps → falls through to file serving below.
    if (!frontend && appId) {
      deps.ensureFrameworkRegistered(appId, join(workspace, "apps", appId), Number(selfPort()));
      frontend = deps.readDevServerRecord(appId);
    }
    if (frontend && frontend.kind === "frontend") {
      if (answerLiveReloadPoll(url, res)) return true;
      let warm = false;
      try { warm = deps.ensureDevServerRunning(appId).status === "running"; } catch {}
      const decision = decideFrontendServe({
        warm,
        tunneled: cameThroughPhoneTunnel(req) || !!req.headers[DOOR_HEADER],
        port: frontend.port,
        pathAndQuery: url.pathname + url.search,
      });
      if (decision.mode === "redirect") {
        res.writeHead(302, { Location: decision.location, "Cache-Control": "no-store" });
        res.end();
        return true;
      }
      deps.proxyFrontendDevServer(req, res, frontend.port, url, deriveConnectorCapability(config.authToken), { publicDir, uiPort: config.port, operatorToken: config.authToken });
      return true;
    }
  }

  const serveRoot = distDir ?? workspace;
  const servePathname = distDir ? (url.pathname.slice(`/apps/${appId}`.length) || "/") : url.pathname;
  // Shared with the app_build smoke gate's local origin (app-serving-policy.ts)
  // so the gate resolves a request to the same file this route would.
  const resolved = resolveAppStaticFile(serveRoot, servePathname, distDir !== null);
  if (resolved.kind === "forbidden") { json(403, { error: "Path traversal blocked" }); return true; }
  if (resolved.kind === "not-found") return false;
  const appFile = resolved.path;

  const ext = appFile.split(".").pop() || "";
  const headers: Record<string, string> = { "Content-Type": APP_CONTENT_TYPES[ext] || "application/octet-stream" };
  if (ext !== "html") {
    // Asked for again on every open, and sent again only when it changed.
    headers["Cache-Control"] = "private, no-cache";
    const fd = openSync(appFile, "r");
    try {
      const why = unplayable(fd, appFile, headers["Content-Type"], true);
      if (why !== null) sendUnplayable(res, headers, why);
      else sendTagged(req, res, headers, readFileSync(fd));
    } finally { closeSync(fd); }
    return true;
  }

  if (appId) { try { deps.ensureDevServerRunning(appId); } catch {} }
  const html = readFileSync(appFile, "utf-8");
  // A mockup runs no script of its own: only the frame bridge, by this
  // response's nonce, and it is handed no capability at all.
  if (isMockupPage(html)) {
    const nonce = randomBytes(16).toString("base64");
    Object.assign(headers, mockupPageHtmlHeaders(uiOrigins(config.port), nonce));
    res.writeHead(200, headers);
    res.end(withBootstrap(html, cameThroughPhoneTunnel(req) ? "" : ideFrameBridgeScript(publicDir, config.port, nonce)));
    return true;
  }
  // Shared with the app_build smoke gate's local origin (app-serving-policy.ts)
  // so the gate loads a build under the SAME policy this route serves it with.
  Object.assign(headers, workspaceAppHtmlHeaders(uiOrigins(config.port)));
  // This page runs on the agent origin: it is handed the connector capability,
  // never the operator token. A phone over the broker gets the fetch error
  // pipe; on the desktop the page may be the IDE preview, so it gets the frame
  // bridge, which is inert unless the UI frames it.
  const connectorCapability = deriveConnectorCapability(config.authToken);
  const instrumentation = cameThroughPhoneTunnel(req)
    ? (appId ? phoneErrorPipeScript(publicDir, appId) : "")
    : ideFrameBridgeScript(publicDir, config.port) + appChatClientScript(publicDir, config.authToken, appId ?? "");
  sendTagged(req, res, headers, withBootstrap(html, connectorBootstrapScript(connectorCapability) + instrumentation)); return true;
}

/** `html` with the server's own scripts first in it. */
function withBootstrap(html: string, bootstrap: string): string {
  // By function: a replacement string would read `$&` in a script as a pattern.
  return html.includes("<head>") ? html.replace("<head>", () => "<head>" + bootstrap) : html.includes("<body>") ? html.replace("<body>", () => "<body>" + bootstrap) : bootstrap + html;
}
