/**
 * How LAX serves a workspace app's static files — the response HEADERS and the
 * request-path → file RESOLUTION, in ONE definition shared by everything that
 * RESOLVES AN APP REQUEST: the `/apps/<id>/…` route on the agent origin
 * (workspace-app-serving.ts, agent-origin.ts) and the app_build smoke gate's
 * origin (app-build-smoke-origin.ts).
 *
 * Not everything that touches an app's files is a request resolver. Notably
 * `src/routes/apps-bundle.ts` picks the same dist/-then-source-`index.html`
 * entry when it packs an app for the phone's OFFLINE runtime — no request, no
 * headers, its own budget/encoding rules. That is a different concern, not a
 * fork of this one, but a reader changing the precedence here should know it
 * exists.
 *
 * Both used to be inline in workspace-app-serving.ts. That made the app_build
 * smoke gate structurally unable to check either: the gate loaded static builds
 * from `file://`, where there is no CSP and no route shape at all, so it
 * observed a render the user could never get and a static source scan had to
 * stand in for the missing evidence. The gate now serves the build from a local
 * origin using THESE headers and THIS resolver (app-build-smoke-origin.ts), so
 * a refusal or a missing asset is observed rather than guessed — and because
 * both sides read this module, the gate cannot drift from what the server does.
 *
 * Imports only node:fs/path, confineToDir and the design-fonts leaf, all of
 * which the server route and the build gate already depend on: neither
 * subsystem is dragged into the other.
 */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { confineToDir } from "../security/layer/index.js";
import { FONT_URL_PREFIX } from "../tools/design-fonts.js";
import { appPermissionsPolicy } from "../broker-transport/vendor/index.js";

/** The CSP part every app document on the agent origin carries, whichever
 *  route renders it (static, dev-server proxy, registry renderer).
 *
 *  Each app is served from an origin of its own (agent-origin.ts) and framed by
 *  the UI on another loopback port, so framing is granted to the app itself
 *  and to `framers`, the UI's origins by name (ide-frame-bridge.ts uiOrigins),
 *  never to loopback at large: one app cannot frame another. `sandbox` keeps
 *  the app its own origin for storage and its own requests, but withholds
 *  top-level navigation: a framed app cannot steer the shell around it. */
export function agentAppFramingCsp(framers: readonly string[]): string {
  return `frame-ancestors ${["'self'", ...framers].join(" ")}; ` +
    "sandbox allow-scripts allow-same-origin allow-forms allow-modals allow-popups " +
    "allow-popups-to-escape-sandbox allow-downloads allow-pointer-lock";
}

/** The script every route that serves an app document injects, so the app can
 *  reach a backend through /api/connectors/*. Export strips it by this shape. */
export function connectorBootstrapScript(connectorCapability: string): string {
  return `<script>window.__LAX_CONNECTOR_TOKEN__=${JSON.stringify(connectorCapability)};</script>`;
}

/** What an app the agent built may ask the browser for, for every way an app is
 *  served (a workspace page here, a registered app in routes/apps.ts). It comes
 *  from the phone↔desktop contract (vendor/apps.ts APP_DEVICE_CAPABILITIES), which
 *  the phone's live and downloaded viewers read too, so an app that works on one
 *  surface works on the others. The browser or phone still asks the user for each. */
export const AGENT_APP_PERMISSIONS_POLICY = appPermissionsPolicy();

/** LAX's own pages (static-assets.ts): the voice and screen features use the
 *  camera and microphone; nothing in the interface asks where you are. */
export const UI_PAGE_PERMISSIONS_POLICY = "camera=(self), microphone=(self), geolocation=()";

/** Content-Security-Policy for one of LAX's own pages (static-assets.ts). It is
 *  the page's whole policy: the response header carries it, and app.html holds
 *  no <meta> policy beside it that could say something else.
 *
 *  `filesOrigin` is this server's shared agent origin (agent-origin.ts), where
 *  the UI origin's /files redirect lands. A picture from the workspace that a
 *  chat reply embeds is drawn from there, so `img-src` names that one origin.
 *  Never loopback at large, as `frame-src` and `connect-src` do: an <img> the
 *  agent's reply wrote would then send a GET to any program listening on this
 *  machine. Pictures from the web stay refused, since their address is a way
 *  out for whatever the reply was talked into putting in it. The origin's port
 *  is new at each server start, so a page that outlives a restart has to be
 *  loaded again before it draws workspace pictures (the desktop reloads its
 *  window itself).
 *
 *  `framable` is account.html alone, which settings frames. An agent frame
 *  that navigates itself to any other UI page would otherwise sit inside the
 *  shell same-origin. */
export function uiPageCsp(page: { filesOrigin: string; framable: boolean }): string {
  return "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
    `img-src 'self' data: blob: ${page.filesOrigin}; ` +
    "connect-src 'self' http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*; " +
    "media-src 'self' blob: mediastream:; frame-src 'self' http://127.0.0.1:* http://localhost:*; " +
    `frame-ancestors ${page.framable ? "'self'" : "'none'"}; object-src 'none'; base-uri 'self'; form-action 'self'`;
}

/** Content-Security-Policy for a served workspace app's HTML document.
 *  `connect-src` deliberately admits loopback on any port: apps legitimately
 *  call their own dev server / local sidecars. Everything else off-origin is
 *  refused, which is why an app that needs a remote API cannot work here. */
const WORKSPACE_APP_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob:; connect-src 'self' http://127.0.0.1:* http://localhost:*; " +
  "object-src 'none'; base-uri 'self'; form-action 'self'; ";

/** Content-Security-Policy for a mockup's page (app-runtime/mockup-document.ts):
 *  the only script that runs is one the server put there with this response's
 *  `nonce`. A mockup holds no scripts of its own, and a hand copy is another
 *  page's document as that page reported it (app-runtime/hand-copy.ts), so a
 *  handler attribute or script that cleaning missed is refused by the browser
 *  here, whatever the file holds. Beyond pictures and fonts beside it, it
 *  fetches nothing. */
function mockupPageCsp(nonce: string): string {
  return `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; ` +
    "object-src 'none'; base-uri 'none'; form-action 'none'; ";
}

/** The headers a mockup's page is served with, in place of workspaceAppHtmlHeaders'. */
export function mockupPageHtmlHeaders(framers: readonly string[], nonce: string): Readonly<Record<string, string>> {
  return Object.freeze({ ...workspaceAppHtmlHeaders(framers), "Content-Security-Policy": mockupPageCsp(nonce) + agentAppFramingCsp(framers) });
}

/** Security + cache headers sent with a served app's HTML (not with its assets —
 *  the policy that governs a page comes from the document response). `framers`
 *  is who may frame it besides itself: the UI's origins on the served route,
 *  nobody for the smoke gate, which loads the page top-level. */
export function workspaceAppHtmlHeaders(framers: readonly string[]): Readonly<Record<string, string>> {
  return Object.freeze({
    "Content-Security-Policy": WORKSPACE_APP_CSP + agentAppFramingCsp(framers),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": AGENT_APP_PERMISSIONS_POLICY,
    "Cache-Control": "no-cache, must-revalidate",
    "Pragma": "no-cache",
  });
}

/** Extension → Content-Type for app files. */
export const APP_CONTENT_TYPES: Readonly<Record<string, string>> = Object.freeze({
  html: "text/html", css: "text/css", js: "application/javascript", json: "application/json",
  png: "image/png", svg: "image/svg+xml", ico: "image/x-icon", webp: "image/webp",
  jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", woff: "font/woff", woff2: "font/woff2",
  map: "application/json", wasm: "application/wasm", txt: "text/plain",
});

/** Outcome of resolving one app request path to a file on disk. */
export type AppFileResolution =
  | { kind: "file"; path: string }
  | { kind: "forbidden" }
  | { kind: "not-found" };

/**
 * Resolve an app-relative request path to a servable file, exactly the way the
 * `/apps/<id>/…` route does.
 *
 * @param serveRoot     directory the app is served out of — a finished build's
 *                      `dist/` (see {@link staticBuildDistDir}) or the app dir.
 * @param servePathname request path relative to the app's mount point.
 * @param spaFallback   route an extensionless miss to `index.html`. True only
 *                      for a built dist/, where client-side routing owns URLs.
 */
export function resolveAppStaticFile(
  serveRoot: string, servePathname: string, spaFallback: boolean,
): AppFileResolution {
  let file = confineToDir(serveRoot, "." + servePathname);
  if (!file) return { kind: "forbidden" };
  try {
    if (existsSync(file) && statSync(file).isDirectory()) {
      const index = confineToDir(serveRoot, join(file, "index.html"));
      if (index && existsSync(index)) file = index;
    }
  } catch { /* stat race → the existence checks below still decide */ }
  if (spaFallback && !existsSync(file) && !/\.[a-z0-9]+$/i.test(servePathname)) {
    const index = confineToDir(serveRoot, "index.html");
    if (index) file = index;
  }
  if (!existsSync(file)) return { kind: "not-found" };
  // A directory with no index.html. Reading it throws EISDIR from inside the
  // request listener, which writes NO response at all and leaves the socket
  // hanging until the client's own timeout. "Not found" is the honest answer,
  // and it is the answer a caller without a crash guard needs.
  try { if (statSync(file).isDirectory()) return { kind: "not-found" }; } catch { return { kind: "not-found" }; }
  return { kind: "file", path: file };
}

/** File types under the bundled-font route; anything else there is refused. */
const FONT_FILE_RE = /\.(css|woff2|txt)$/i;

/**
 * Resolve a request for a bundled design-system face (design-fonts.ts) to its
 * file under `<publicDir>/vendor/fonts/`, or null when the path is not under
 * the font route at all. Shared by the agent origin and the build gate's
 * origin, so a page that loads its face in the app loads it in the gate too.
 */
export function resolveBundledFontFile(publicDir: string, pathname: string): AppFileResolution | null {
  if (!pathname.startsWith(FONT_URL_PREFIX)) return null;
  const rel = pathname.slice(FONT_URL_PREFIX.length);
  if (!FONT_FILE_RE.test(rel)) return { kind: "not-found" };
  const file = confineToDir(join(publicDir, "vendor", "fonts"), rel);
  if (!file) return { kind: "forbidden" };
  try { if (!existsSync(file) || statSync(file).isDirectory()) return { kind: "not-found" }; } catch { return { kind: "not-found" }; }
  return { kind: "file", path: file };
}
