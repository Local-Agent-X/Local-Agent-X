import { MP4_START } from "../tools/shared/media-samples.test-helper.js";
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import http from "node:http";
import dns from "node:dns";
import { Socket, type AddressInfo } from "node:net";
import { mkdtempSync, readdirSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequestHandler } from "./request-handler.js";
import { agentOrigin, startAgentOrigin } from "./agent-origin.js";
import { ensureAppOrigin } from "./app-origins.js";
import { deriveFilesLinkCapability, signServedMediaPath } from "./agent-file-links.js";
import { deriveConnectorCapability } from "./app-connector-auth.js";
import { getRuntimeConfig, setRuntimeConfig } from "../config.js";
import { LOCAL_ONLY_BLOCK_MESSAGE } from "../local-only-policy.js";
import { setServerPort } from "../server-utils.js";
import { canonicalFetch } from "../tools/web-egress.js";
import type { ServerContext } from "../server-context.js";
import { RBACManager } from "../rbac.js";
import { SecurityLayer } from "../security/index.js";
import { writeRunTargetManifest } from "../tools/app-run-target.js";
import type { LAXConfig } from "../types.js";

// ── F1 behavioral proof ─────────────────────────────────────────────────
// These tests stand up the REAL request handler over a loopback HTTP socket
// and drive it with real fetch(). They prove the auth-gate fix end-to-end:
//   - the deleted User-Agent exemption (spoofed UA no longer bypasses auth)
//   - the deleted kraken/fastmail prefix exemptions
//   - the least-privilege `agent` token is denied sensitive sinks
//   - a valid operator token still reaches the legitimate route
//   - the genuine auth-exempt set (/api/health) is preserved
//
// The auth gate (request-handler.ts ~73-92) runs BEFORE any route dispatch,
// so the 401/403 cases never touch route ctx — only the operator-200 case
// reaches the secrets route and exercises secretsStore.get().

const OP_TOKEN = "OP_TOKEN_" + "a1b2c3d4e5f60718293a4b5c6d7e8f90"; // 32 hex
const SEEDED_NAME = "SEEDED";
const SEEDED_VALUE = "s3cr3t-value";

let server: http.Server;
let agentServer: http.Server;
let port: number;
let tmpDir: string;
let rbac: RBACManager;

// One typed builder confines every cast. Real instances for the
// security-critical pieces (config, rbac, security, secretsStore); minimal
// inert stubs for everything else — the auth gate never reads them, and the
// route handlers guard on method/pathname before touching ctx fields.
function makeDeps() {
  const config = {
    port: 7099,
    authToken: OP_TOKEN,
    workspace: join(tmpDir, "workspace"),
    maxUploadBytes: 104857600,
  } as unknown as LAXConfig; // partial — handler only reads port/authToken here

  const secretsStore = {
    // Only `get` is exercised by the reveal route. Returns the seeded value
    // for the known name, undefined otherwise (→ 404).
    get: (name: string) => (name === SEEDED_NAME ? SEEDED_VALUE : undefined),
    list: () => [],
    listQuarantined: () => [],
  };

  const noop = () => {};
  // Inert stubs: shape-only, never invoked by the auth gate or by the
  // secrets-reveal route. `as unknown as T` is confined to this builder.
  const deps = {
    config,
    security: new SecurityLayer(join(tmpDir, "workspace"), "common"),
    toolPolicy: {} as unknown as never,
    rbac,
    dataDir: tmpDir,
    publicDir: join(tmpDir, "public"),
    sessionStore: {} as unknown as never,
    memoryIndex: {} as unknown as never,
    memoryManager: {} as unknown as never,
    secretsStore: secretsStore as unknown as never,
    cronService: {} as unknown as never,
    integrations: {} as unknown as never,
    whatsappBridge: {} as unknown as never,
    telegramBridge: {} as unknown as never,
    agentSync: {} as unknown as never,
    // `get` returns undefined for an unregistered app id — the production
    // AppRegistry behavior that makes handleAppRoutes fall through to the
    // static-file / dist serving path for a workspace-only (static-build) app.
    appRegistry: { get: () => undefined } as unknown as never,
    agentRunStore: {} as unknown as never,
    agentTemplateStore: {} as unknown as never,
    issueStore: {} as unknown as never,
    projectStore: {} as unknown as never,
    allAgentTools: [],
    toolRegistry: {} as unknown as never,
    bridgeTools: [],
    getOrCreateSession: (() => ({})) as unknown as never,
    saveSession: (async () => {}) as unknown as never,
    flushSession: (async () => {}) as unknown as never,
    getChatWs: (() => undefined) as unknown as never,
    broadcastAll: noop,
    activeOnEventBySession: new Map(),
    activeBrowserSessionIdRef: { value: "" },
    activeRuntimeBySession: new Map(),
  };
  return deps as unknown as Parameters<typeof createRequestHandler>[0];
}

const REPORT_JOB_ID = "cron_testjob";

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "request-handler-test-"));
  mkdirSync(join(tmpDir, "public"), { recursive: true });
  writeFileSync(join(tmpDir, "public", "app.html"), "<!doctype html><html><head><title>core</title></head><body>shell</body></html>");
  writeFileSync(join(tmpDir, "public", "account.html"), "<!doctype html><html><head><title>account</title></head><body>account</body></html>");
  mkdirSync(join(tmpDir, "public", "js"), { recursive: true });
  mkdirSync(join(tmpDir, "public", "css"), { recursive: true });
  mkdirSync(join(tmpDir, "public", "vendor"), { recursive: true });
  writeFileSync(join(tmpDir, "public", "bundle.html"), [
    '<!doctype html><html><head>',
    '<script src="/js/one.js"></script>',
    '<link rel="stylesheet" href="/css/site.css?v=v1">',
    '<script src="/vendor/lib.js"></script>',
    '<script type="module" src="/js/mod.js?v=v2"></script>',
    "</head><body>bundle</body></html>",
  ].join(""));
  writeFileSync(join(tmpDir, "public", "js", "one.js"), "window.bundleContract = true;");
  writeFileSync(join(tmpDir, "public", "css", "site.css"), "body{color:#000}");
  writeFileSync(join(tmpDir, "public", "vendor", "lib.js"), "window.vendorContract = true;");
  writeFileSync(join(tmpDir, "public", "js", "mod.js"), "export {};");
  mkdirSync(join(tmpDir, "workspace", "videos"), { recursive: true });
  writeFileSync(join(tmpDir, "workspace", "videos", "sample.mp4"), Buffer.concat([MP4_START, Buffer.from("0123456789")]));
  // Seed a cron report so /api/cron/<id>/reports/latest renders 200 HTML.
  // dataDir === tmpDir, and the route reads <dataDir>/cron/reports/<id>/*.md.
  const reportDir = join(tmpDir, "cron", "reports", REPORT_JOB_ID);
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(join(reportDir, "report.md"), "# Mission report\n\nbody.");
  // Real RBAC: gives the operator token (= config.authToken) and the
  // per-process internal `agent` token via getInternalAgentToken().
  rbac = new RBACManager(tmpDir, OP_TOKEN);
  const deps = makeDeps();
  server = http.createServer(createRequestHandler(deps));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  port = (server.address() as AddressInfo).port;
  // Agent paths redirect to the agent origin; stand it up as boot does. The
  // real public dir supplies the IDE frame bridge it injects into app pages.
  const ctx = { config: deps.config, appRegistry: deps.appRegistry } as unknown as ServerContext;
  agentServer = await startAgentOrigin({ config: deps.config, publicDir: fileURLToPath(new URL("../../public", import.meta.url)), getCtx: () => ctx, appPortsFile: join(tmpDir, "app-origin-ports.json") });
});

afterAll(async () => {
  agentServer.closeAllConnections();
  await new Promise<void>((r) => agentServer.close(() => r()));
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(tmpDir, { recursive: true, force: true });
});

const base = () => `http://127.0.0.1:${port}`;

describe("F1: auth gate over a real HTTP round-trip", () => {
  it("spoofed User-Agent with NO token cannot reveal a secret (deleted UA exemption — critical regression guard)", async () => {
    const res = await fetch(`${base()}/api/secrets/X/reveal`, {
      headers: { "User-Agent": "LocalAgentX/0.1" },
    });
    expect(res.status).toBe(401);
  });

  it("spoofed User-Agent 'SecretAgentX' with NO token is still 401", async () => {
    const res = await fetch(`${base()}/api/secrets/X/reveal`, {
      headers: { "User-Agent": "SecretAgentX" },
    });
    expect(res.status).toBe(401);
  });

  it("NO token on the connector proxy is 401 (no proxy prefix exemptions)", async () => {
    // POST is allowed for same-origin loopback (no Origin header → no CSRF
    // block), so the auth gate is what produces the 401 here.
    const res = await fetch(`${base()}/api/connectors/fastmail/jmap/api`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(401);
  });

  it("NO token on the connector listing is 401 (prefix exemption removed)", async () => {
    const res = await fetch(`${base()}/api/connectors`);
    expect(res.status).toBe(401);
  });

  it("least-privilege agent token is denied the sensitive secrets sink (403)", async () => {
    const res = await fetch(`${base()}/api/secrets/X/reveal`, {
      headers: { Authorization: `Bearer ${rbac.getInternalAgentToken()}` },
    });
    expect(res.status).toBe(403);
  });

  it("operator token reaches the reveal route and returns the seeded value (200) — fix did not over-block the UI path", async () => {
    const res = await fetch(`${base()}/api/secrets/${SEEDED_NAME}/reveal`, {
      headers: { Authorization: `Bearer ${OP_TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { name: string; value: string };
    expect(body.value).toBe(SEEDED_VALUE);
  });

  it("auth-exempt /api/health stays open without a token (exempt set preserved)", async () => {
    const res = await fetch(`${base()}/api/health`);
    expect(res.status).not.toBe(401);
  });

  // ── SC-5: only bare /api/health is exempt — subroutes stay gated ──────────
  // The old `/api/health/` PREFIX exemption leaked provider status and queue
  // depth / active-op counts to any token-less local process. The exemption is
  // now an exact-match Set, so the subtree requires auth like any other read.
  it("/api/health/providers requires a token (SC-5: no /api/health/ prefix exemption)", async () => {
    const res = await fetch(`${base()}/api/health/providers`);
    expect(res.status).toBe(401);
  });

  it("/api/health/workers requires a token (SC-5: queue depth / active-op counts are not public)", async () => {
    const res = await fetch(`${base()}/api/health/workers`);
    expect(res.status).toBe(401);
  });

  // ── Browser-openable report HTML route: ?token= auth ────────────────────
  // Regression for the worker-card "Open report" link returning
  // {"error":"Unauthorized"}. A top-level browser navigation can't send an
  // Authorization header, so this GET route accepts ?token=. The next two
  // tests fence that exception so it never widens to other routes.

  it("report-latest with ?token= (no Authorization header) renders the report — the Open-link fix", async () => {
    const res = await fetch(`${base()}/api/cron/${REPORT_JOB_ID}/reports/latest?token=${OP_TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("Mission report");
  });

  it("report-latest with NO token is still 401 (the route is not public)", async () => {
    const res = await fetch(`${base()}/api/cron/${REPORT_JOB_ID}/reports/latest`);
    expect(res.status).toBe(401);
  });

  it("?token= is NOT honored on a non-allowlisted /api GET route (no security regression)", async () => {
    // Same valid operator token in the query string, but on the secrets-reveal
    // route. The gate must ignore it there → 401, proving the query-token
    // exception is confined to the browser-openable allowlist.
    const res = await fetch(`${base()}/api/secrets/${SEEDED_NAME}/reveal?token=${OP_TOKEN}`);
    expect(res.status).toBe(401);
  });
});

// ── C7 round-2: the egress-granting /api/local-runtimes route is agent-fenced ──
// The C7 fold made every settings.localRuntimes entry widen the agent's OWN
// egress (each entry = an exact host:port evaluateWebFetch then allows). That
// turns the WRITE route into a privilege boundary: an injected agent's self-call
// auto-carries the internal agent token (tools/web-egress.ts selfCallAuthHeader),
// so unless the route is fenced the agent could POST an arbitrary LAN host into
// its own egress allowlist and then reach it — a confused-deputy escalation.
// These drive the REAL authorizeRequest gate over a live socket (the earlier
// route test called the handler with a hand-picked "owner" role, bypassing it)
// and prove the attack entry never comes into existence.
describe("C7: agent role is fenced out of the egress-granting /api/local-runtimes route", () => {
  const AGENT = () => rbac.getInternalAgentToken();
  const ATTACK = "http://192.168.66.66:11434"; // a LAN host the operator never named

  it("agent self-call POST is denied AT checkEndpoint (403 with the RBAC reason, not a CSRF/401)", async () => {
    const res = await fetch(`${base()}/api/local-runtimes`, {
      method: "POST",
      headers: { Authorization: `Bearer ${AGENT()}`, "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "ollama", baseUrl: ATTACK }),
    });
    expect(res.status).toBe(403);
    // Pin the denial to the RBAC endpoint gate: the reason string is
    // checkEndpoint's ("...cannot access..."), distinguishing it from the CSRF
    // 403 ("Cross-origin mutation blocked") so this can't pass for the wrong reason.
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("cannot access");
  });

  it("agent self-call DELETE is denied too (both mutating methods fenced)", async () => {
    const res = await fetch(`${base()}/api/local-runtimes?baseUrl=${encodeURIComponent(ATTACK)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${AGENT()}` },
    });
    expect(res.status).toBe(403);
  });

  it("operator token clears the gate and reaches the handler (settings UI path unaffected)", async () => {
    // Empty body → the route's own 400 (Invalid JSON). The contract under test
    // is that it is NEITHER 401 NOR 403: operator passed the RBAC boundary and
    // reached the handler, so the fence didn't over-block the legitimate path.
    const res = await fetch(`${base()}/api/local-runtimes`, {
      method: "POST",
      headers: { Authorization: `Bearer ${OP_TOKEN}` },
    });
    expect(res.status).not.toBe(401);
    expect(res.status).not.toBe(403);
    expect(res.status).toBe(400);
  });

  it("attack chain dies at the gate: an agent-POST'd entry never comes into existence", async () => {
    // The refutation in one assertion: after the agent's denied self-call, no
    // settings.localRuntimes entry for the attack host exists — so the C7 egress
    // carve-out never opens for it. Read the truth through the operator GET,
    // which returns manualRuntimeEntries() (the same set the carve-out derives).
    const attempt = await fetch(`${base()}/api/local-runtimes`, {
      method: "POST",
      headers: { Authorization: `Bearer ${AGENT()}`, "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "ollama", baseUrl: ATTACK }),
    });
    expect(attempt.status).toBe(403); // never reached the persisting handler

    const view = await fetch(`${base()}/api/local-runtimes`, {
      headers: { Authorization: `Bearer ${OP_TOKEN}` },
    });
    expect(view.status).toBe(200);
    const body = (await view.json()) as { manual: Array<{ baseUrl: string }> };
    expect(body.manual.some((m) => m.baseUrl.includes("192.168.66.66"))).toBe(false);
  });
});

// ── Static-build app serving ────────────────────────────────────────────────
// A finished frontend-spa build serves its built dist/ directly at /apps/<id>/
// with NO dev server (app-run-target marker). These prove the request handler
// rebases the URL under dist/, serves the built assets, and history-falls-back
// deep links to index.html — the behavior that lets a client-only app open in a
// plain browser tab / offline.
describe("static-build app serving (/apps/<id>/ → dist/)", () => {
  const APP = "spa-app";
  beforeAll(() => {
    const appDir = join(tmpDir, "workspace", "apps", APP);
    mkdirSync(join(appDir, "dist", "assets"), { recursive: true });
    writeFileSync(join(appDir, "dist", "index.html"), "<!doctype html><html><head><title>built</title></head><body><div id=root></div><script type=module src=\"/apps/spa-app/assets/app.js\"></script></body></html>");
    writeFileSync(join(appDir, "dist", "assets", "app.js"), "console.log('built spa');");
    writeRunTargetManifest(appDir, { mode: "static-build", distDir: "dist", framework: "vite" });
  });

  it("serves the built index.html at /apps/<id>/ with the connector bootstrap injected", async () => {
    const res = await fetch(`${base()}/apps/${APP}/`);
    expect(res.status).toBe(200);
    expect(new URL(res.url).origin).toBe(await ensureAppOrigin(APP)); // served after the UI's redirect, by the app's own origin, never the UI's
    expect(new URL(res.url).origin).not.toBe(agentOrigin());
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("<title>built</title>");
    expect(html).toContain("__LAX_CONNECTOR_TOKEN__");   // operator token stripped, connector cap injected
  });

  it("serves a built asset under dist/ with the right content-type", async () => {
    const res = await fetch(`${base()}/apps/${APP}/assets/app.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/javascript");
    expect(await res.text()).toContain("built spa");
  });

  it("deep-links (client routes) history-fall-back to index.html", async () => {
    const res = await fetch(`${base()}/apps/${APP}/dashboard/settings`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("<title>built</title>");
  });

  it("a missing ASSET (has a file extension) 404s — it must NOT fall back to index.html", async () => {
    const res = await fetch(`${base()}/apps/${APP}/assets/missing.js`);
    expect(res.status).toBe(404);
  });
});

interface ContractOutcome {
  status: number;
  contentType: string;
  cacheControl: string;
  body: string;
}

async function outcome(path: string, init?: RequestInit): Promise<ContractOutcome> {
  const response = await fetch(`${base()}${path}`, init);
  return {
    status: response.status,
    contentType: response.headers.get("content-type") || "",
    cacheControl: response.headers.get("cache-control") || "",
    body: await response.text(),
  };
}

describe("request-handler extraction preserves the recorded legacy contract", () => {
  it("matches representative API, static, media, app fallback, and traversal outcomes", async () => {
    const auth = { Authorization: `Bearer ${OP_TOKEN}` };
    const actual = {
      unauthenticatedApi: await outcome(`/api/secrets/${SEEDED_NAME}/reveal`),
      authenticatedApi: await outcome(`/api/secrets/${SEEDED_NAME}/reveal`, { headers: auth }),
      coreStatic: await outcome("/app.html"),
      mediaWithRange: await outcome(`/videos/sample.mp4?token=${OP_TOKEN}`, { headers: { Range: `bytes=${MP4_START.length + 2}-${MP4_START.length + 5}` } }),
      appDeepLink: await outcome("/apps/spa-app/dashboard/settings"),
      appTraversal: await outcome(`/apps/spa-app/%2e%2e%2fsecret.txt`),
      protectedTraversal: await outcome(`/files/%2e%2e%2fsecret.txt?ft=${deriveFilesLinkCapability(OP_TOKEN)}`),
    };

    expect(actual).toEqual({
      unauthenticatedApi: { status: 401, contentType: "application/json", cacheControl: "", body: '{"error":"Unauthorized"}' },
      authenticatedApi: { status: 200, contentType: "application/json", cacheControl: "", body: `{"name":"${SEEDED_NAME}","value":"${SEEDED_VALUE}"}` },
      coreStatic: { status: 200, contentType: "text/html", cacheControl: "no-cache, must-revalidate", body: "<!doctype html><html><head><title>core</title></head><body>shell</body></html>" },
      // A range is answered with that piece since 2026-11-26 (server/byte-range.ts):
      // a video too big for the phone's tunnel plays in pieces.
      mediaWithRange: { status: 206, contentType: "video/mp4", cacheControl: "", body: "2345" },
      appDeepLink: expect.objectContaining({ status: 200, contentType: "text/html", cacheControl: "no-cache, must-revalidate" }),
      appTraversal: { status: 404, contentType: "application/json", cacheControl: "", body: '{"error":"Not found"}' },
      protectedTraversal: { status: 403, contentType: "application/json", cacheControl: "", body: '{"error":"Path traversal blocked"}' },
    });
    expect(actual.appDeepLink.body).toContain("<title>built</title>");
    expect(actual.appDeepLink.body).toContain("__LAX_CONNECTOR_TOKEN__");
  });

  it("never renders an agent path on the UI origin, whatever the token", async () => {
    for (const path of ["/apps/spa-app/", `/apps/spa-app/?token=${OP_TOKEN}`, "/dashboards/spa-app"]) {
      const res = await fetch(`${base()}${path}`, { redirect: "manual", headers: { Authorization: `Bearer ${OP_TOKEN}` } });
      expect(res.status, path).toBe(302);
      const location = res.headers.get("location") ?? "";
      expect(new URL(location).origin, path).toBe(await ensureAppOrigin("spa-app"));
      expect(location, path).not.toContain(OP_TOKEN);
    }
    const files = await fetch(`${base()}/files/secret.txt?token=${OP_TOKEN}`, { redirect: "manual" });
    expect(files.status).toBe(401);
  });

  it("serves workspace SVG media on the UI origin with no origin and no script", async () => {
    mkdirSync(join(tmpDir, "workspace", "images"), { recursive: true });
    writeFileSync(join(tmpDir, "workspace", "images", "chart.svg"), "<svg xmlns='http://www.w3.org/2000/svg'><script>parent.desktop</script></svg>");
    const res = await fetch(`${base()}/images/chart.svg?token=${OP_TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe("sandbox; script-src 'none'");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("keeps query-token authentication confined to the browser report allowlist", async () => {
    const actual = {
      report: await outcome(`/api/cron/${REPORT_JOB_ID}/reports/latest?token=${OP_TOKEN}`),
      ordinaryApi: await outcome(`/api/secrets/${SEEDED_NAME}/reveal?token=${OP_TOKEN}`),
    };
    expect(actual.report.status).toBe(200);
    expect(actual.report.contentType).toContain("text/html");
    expect(actual.ordinaryApi).toEqual({ status: 401, contentType: "application/json", cacheControl: "", body: '{"error":"Unauthorized"}' });
  });

  it("preserves connector capability scope through the request auth gate", async () => {
    const capability = deriveConnectorCapability(OP_TOKEN);
    const connector = await outcome("/api/connectors/INVALID", { headers: { Authorization: `Bearer ${capability}` } });
    const nonConnector = await outcome(`/api/secrets/${SEEDED_NAME}/reveal`, { headers: { Authorization: `Bearer ${capability}` } });
    expect(connector).toEqual({ status: 400, contentType: "application/json", cacheControl: "", body: '{"error":"Connector name must be a lowercase slug."}' });
    expect(nonConnector).toEqual({ status: 401, contentType: "application/json", cacheControl: "", body: '{"error":"Unauthorized"}' });
  });

  it("preserves exact HTML security headers and immutable static bundle caching", async () => {
    const core = await fetch(`${base()}/app.html`);
    expect(Object.fromEntries([
      "content-security-policy", "x-content-type-options", "x-frame-options",
      "referrer-policy", "permissions-policy", "cache-control", "pragma",
    ].map(name => [name, core.headers.get(name)]))).toEqual({
      // img-src names the files origin: a workspace picture a chat reply embeds
      // is drawn from there (app-serving-policy.ts uiPageCsp).
      "content-security-policy": `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: ${agentOrigin()}; connect-src 'self' http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*; media-src 'self' blob: mediastream:; frame-src 'self' http://127.0.0.1:* http://localhost:*; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'`,
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "permissions-policy": "camera=(self), microphone=(self), geolocation=()",
      "cache-control": "no-cache, must-revalidate",
      pragma: "no-cache",
    });

    // Settings frames account.html; it is the one UI page that may be framed.
    const account = await fetch(`${base()}/account.html`);
    expect(account.headers.get("content-security-policy")).toContain("frame-ancestors 'self';");
    expect(account.headers.get("x-frame-options")).toBe("SAMEORIGIN");

    const page = await fetch(`${base()}/bundle.html`);
    const html = await page.text();
    const bundlePath = html.match(/src="(\/js\/_bundle\/[^"?]+)\?v=\d+"/)?.[1];
    expect(bundlePath).toBe("/js/_bundle/bundle.js");
    const bundle = await fetch(`${base()}${bundlePath}`);
    expect(bundle.status).toBe(200);
    expect(bundle.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(bundle.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await bundle.text()).toContain("window.bundleContract = true;");
  });

  // Regression (boot lag): assets used to ship with no Cache-Control and no
  // validators, so every Electron boot re-downloaded the whole UI. HTML now
  // stamps css/vendor/module-js tags with ?v=<mtime> (served immutable) and
  // unstamped assets revalidate via ETag → 304.
  it("stamps asset tags in HTML and serves stamped-immutable / unstamped-304 assets", async () => {
    const html = await (await fetch(`${base()}/bundle.html`)).text();
    const cssSrc = html.match(/href="(\/css\/site\.css\?v=\d+)"/)?.[1];
    const vendorSrc = html.match(/src="(\/vendor\/lib\.js\?v=\d+)"/)?.[1];
    const modSrc = html.match(/src="(\/js\/mod\.js\?v=\d+)"/)?.[1];
    expect(cssSrc && vendorSrc && modSrc).toBeTruthy(); // hand ?v= replaced by mtime stamps
    for (const src of [cssSrc, vendorSrc, modSrc]) {
      const res = await fetch(`${base()}${src}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(res.headers.get("etag")).toBeTruthy();
    }
    // Unstamped URL (a CSS url() ref can't carry a stamp): cached + revalidated.
    const first = await fetch(`${base()}/css/site.css`);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-cache");
    const etag = first.headers.get("etag");
    expect(etag).toBeTruthy();
    const revalidated = await fetch(`${base()}/css/site.css`, { headers: { "If-None-Match": etag! } });
    expect(revalidated.status).toBe(304);
    expect(await revalidated.text()).toBe("");
  });
});

/** A request sent exactly as written: fetch() would tidy `..` out of a path first. */
function sendRaw(toPort: number, path: string, init: { method?: string; headers?: http.OutgoingHttpHeaders; body?: Buffer } = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: toPort, path, method: init.method ?? "GET", headers: init.headers, agent: false }, res => {
      const received: Buffer[] = [];
      res.on("data", (piece: Buffer) => received.push(piece));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(received).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(init.body);
  });
}

describe("uploaded files on the UI origin", () => {
  const SCRIPTED_SVG = "<svg xmlns='http://www.w3.org/2000/svg'><script>localStorage.getItem('token')</script></svg>";
  const OUTSIDE = "outside the uploads folder";
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const auth = { Authorization: `Bearer ${OP_TOKEN}` };

  beforeAll(() => {
    const uploads = join(tmpDir, "uploads");
    mkdirSync(join(uploads, "sub"), { recursive: true });
    writeFileSync(join(uploads, "drawing.svg"), SCRIPTED_SVG);
    writeFileSync(join(uploads, "SHOUTED.SVG"), SCRIPTED_SVG);
    writeFileSync(join(uploads, "photo.png"), PNG);
    writeFileSync(join(uploads, "tool.exe"), "MZ");
    writeFileSync(join(uploads, "letter.docx"), "PK");
    writeFileSync(join(uploads, "sub", "nested.svg"), SCRIPTED_SVG);
    writeFileSync(join(tmpDir, "outside.txt"), OUTSIDE);
  });

  // The Artifacts panel opens the ref with that one file's signature (routes/artifacts.ts openUrl).
  const openFromPanel = (name: string) => fetch(`${base()}/uploads/${name}?sig=${signServedMediaPath(OP_TOKEN, `/uploads/${name}`)}`);

  const mediaType = (res: Response) => (res.headers.get("content-type") ?? "").split(";")[0].trim();

  it.each(["drawing.svg", "SHOUTED.SVG"])("%s opens as an SVG that may not run its script", async (name) => {
    for (const res of [await openFromPanel(name), await fetch(`${base()}/uploads/${name}?token=${OP_TOKEN}`)]) {
      expect(res.status).toBe(200);
      const directives = (res.headers.get("content-security-policy") ?? "").split(";").map(directive => directive.trim());
      expect(directives).toContain("script-src 'none'");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(mediaType(res)).toBe("image/svg+xml");
      expect(await res.text()).toBe(SCRIPTED_SVG);
    }
    expect((await fetch(`${base()}/uploads/${name}`)).status).toBe(401);
  });

  it("shows a picture inline as its own type, with no script policy", async () => {
    const res = await openFromPanel("photo.png");
    expect(res.status).toBe(200);
    expect(mediaType(res)).toBe("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-disposition")).toBeNull();
    expect(res.headers.get("content-security-policy")).toBeNull();
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true);
  });

  it.each([
    ["tool.exe", "application/octet-stream"],
    ["letter.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ])("downloads %s instead of showing it", async (name, type) => {
    const res = await openFromPanel(name);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="${name}"`);
    expect(mediaType(res)).toBe(type);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it.each([
    "/uploads/sub/nested.svg",
    "/uploads/sub%2fnested.svg",
    "/uploads/%2e%2e%2foutside.txt",
    "/uploads/..%2foutside.txt",
    "/uploads/..%5coutside.txt",
  ])("refuses the file name in %s", async (path) => {
    expect(await sendRaw(port, path, { headers: auth })).toEqual({ status: 400, body: '{"error":"Invalid filename"}' });
  });

  it.each(["/uploads/../outside.txt", "/uploads/%2e%2e/outside.txt"])("%s does not climb out of the uploads folder", async (path) => {
    const answer = await sendRaw(port, path, { headers: auth });
    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect(answer.status).toBeLessThan(500);
    expect(answer.body).not.toContain(OUTSIDE);
  });
});

describe("the size limit on a whole-file upload", () => {
  // 1 MB is the smallest limit the refusal can name: it counts in whole megabytes.
  const LIMIT = 1024 * 1024;
  let smallServer: http.Server;
  let uploads: string;

  beforeAll(async () => {
    const deps = makeDeps();
    const dataDir = join(tmpDir, "small-limit");
    uploads = join(dataDir, "uploads");
    smallServer = http.createServer(createRequestHandler({ ...deps, dataDir, config: { ...deps.config, maxUploadBytes: LIMIT } }));
    await new Promise<void>((r) => smallServer.listen(0, "127.0.0.1", () => r()));
  });

  beforeEach(() => mkdirSync(uploads, { recursive: true }));
  afterEach(() => rmSync(uploads, { recursive: true, force: true }));

  afterAll(async () => {
    smallServer.closeAllConnections();
    await new Promise<void>((r) => smallServer.close(() => r()));
  });

  /** Uploads one text file in a request body of exactly `bodyBytes`. */
  async function upload(bodyBytes: number) {
    const head = Buffer.from('--edge\r\nContent-Disposition: form-data; name="file"; filename="notes.txt"\r\nContent-Type: text/plain\r\n\r\n');
    const tail = Buffer.from("\r\n--edge--\r\n");
    const file = Buffer.alloc(bodyBytes - head.length - tail.length, "a");
    const answer = await sendRaw((smallServer.address() as AddressInfo).port, "/api/upload", {
      method: "POST",
      headers: { Authorization: `Bearer ${OP_TOKEN}`, "Content-Type": "multipart/form-data; boundary=edge", "Content-Length": bodyBytes },
      body: Buffer.concat([head, file, tail]),
    });
    return { file, answer };
  }

  it("refuses a body one byte over the limit, names the limit, and stores nothing", async () => {
    const { answer } = await upload(LIMIT + 1);
    expect(answer.status).toBe(413);
    expect((JSON.parse(answer.body) as { error: string }).error).toMatch(/too large.*\b1\s*MB/i);
    expect(readdirSync(uploads)).toEqual([]);
  });

  it("gives that answer when most of a much larger body is still to be sent", async () => {
    const { answer } = await upload(LIMIT * 20);
    expect(answer.status).toBe(413);
    expect(readdirSync(uploads)).toEqual([]);
  });

  it("stores a body that just fits", async () => {
    const { file, answer } = await upload(LIMIT);
    expect(answer.status).toBe(200);
    const { files } = JSON.parse(answer.body) as { files: { name: string; url: string; size: number }[] };
    expect(files).toEqual([expect.objectContaining({ name: "notes.txt", size: file.length })]);
    const stored = files[0].url.replace("/uploads/", "");
    expect(readdirSync(uploads)).toEqual([stored]);
    expect(readFileSync(join(uploads, stored)).equals(file)).toBe(true);
  });
});

/**
 * The real handler on a server of its own. Its outside services are stand-ins
 * that write down each call a route makes, so a test can say none was made.
 */
async function startRecordingServer(folder: string) {
  const deps = makeDeps();
  const dataDir = join(tmpDir, folder);
  mkdirSync(join(dataDir, "uploads"), { recursive: true });
  const calls: string[] = [];
  const records = <T>(name: string, answer: T) => () => { calls.push(name); return answer; };
  const handler = createRequestHandler({
    ...deps,
    dataDir,
    secretsStore: { ...deps.secretsStore, has: (name: string) => name === SEEDED_NAME } as unknown as never,
    projectStore: { update: records("projectStore.update", { id: "proj-1" }) } as unknown as never,
    appRegistry: { get: () => undefined, suspend: records("appRegistry.suspend", { success: true }) } as unknown as never,
    integrations: { list: () => [], setEnabled: records("integrations.setEnabled", undefined) } as unknown as never,
    agentSync: { getStatus: () => ({ configured: false }), push: records("agentSync.push", { ok: true }) } as unknown as never,
    telegramBridge: { sendMessage: records("telegramBridge.sendMessage", true) } as unknown as never,
    whatsappBridge: { sendMessage: records("whatsappBridge.sendMessage", true) } as unknown as never,
  });
  const recordingServer = http.createServer((req, res) => {
    handler(req, res).catch((error: unknown) => {
      res.writeHead(500);
      res.end(JSON.stringify({ error: String(error) }));
    });
  });
  await new Promise<void>((r) => recordingServer.listen(0, "127.0.0.1", () => r()));
  return {
    port: (recordingServer.address() as AddressInfo).port,
    uploads: join(dataDir, "uploads"),
    calls,
    close: async () => {
      recordingServer.closeAllConnections();
      await new Promise<void>((r) => recordingServer.close(() => r()));
    },
  };
}
type RecordingServer = Awaited<ReturnType<typeof startRecordingServer>>;

const NOTE_UPLOAD = '--edge\r\nContent-Disposition: form-data; name="file"; filename="notes.txt"\r\nContent-Type: text/plain\r\n\r\nhello\r\n--edge--\r\n';

/** Sends a request with the operator's token, so a missing sign-in is never what stops it. */
function sendAsOperator(toPort: number, method: string, path: string, body = "", headers: http.OutgoingHttpHeaders = {}) {
  const contentType = body.startsWith("--edge") ? "multipart/form-data; boundary=edge" : "application/json";
  return sendRaw(toPort, path, {
    method,
    headers: { Authorization: `Bearer ${OP_TOKEN}`, "Content-Type": contentType, "Content-Length": Buffer.byteLength(body), ...headers },
    body: Buffer.from(body),
  });
}

describe("a change sent from another site's page, with the operator's token", () => {
  let app: RecordingServer;

  beforeAll(async () => {
    app = await startRecordingServer("cross-site");
    setServerPort(String(app.port));
  });

  beforeEach(() => {
    rmSync(app.uploads, { recursive: true, force: true });
    mkdirSync(app.uploads, { recursive: true });
    writeFileSync(join(app.uploads, "kept.txt"), "kept");
    app.calls.length = 0;
  });

  afterAll(async () => {
    setServerPort("7007");
    await app.close();
  });

  const CHANGES: [method: string, path: string, body: string][] = [
    ["POST", "/api/upload", NOTE_UPLOAD],
    ["PUT", "/api/projects/proj-1", '{"name":"renamed"}'],
    ["PATCH", "/api/apps/notes", '{"status":"suspended"}'],
    ["DELETE", "/api/uploads", ""],
  ];
  const state = () => ({ files: readdirSync(app.uploads), calls: [...app.calls] });
  const UNCHANGED = { files: ["kept.txt"], calls: [] };

  async function expectRefused(method: string, path: string, body: string, headers: http.OutgoingHttpHeaders) {
    const answer = await sendAsOperator(app.port, method, path, body, headers);
    expect({ status: answer.status, ...state() }).toEqual({ status: 403, ...UNCHANGED });
    expect((JSON.parse(answer.body) as { error: string }).error).toMatch(/cross[- ]?(origin|site)/i);
  }

  it.each(CHANGES)("%s %s is refused by its Origin, and changes nothing", async (method, path, body) => {
    await expectRefused(method, path, body, { Origin: "https://evil.example" });
  });

  it.each(CHANGES)("%s %s is refused by Sec-Fetch-Site alone, and changes nothing", async (method, path, body) => {
    await expectRefused(method, path, body, { "Sec-Fetch-Site": "cross-site" });
  });

  it.each(CHANGES)("%s %s from the app's own page makes its change", async (method, path, body) => {
    const answer = await sendAsOperator(app.port, method, path, body, { Origin: `http://127.0.0.1:${app.port}`, "Sec-Fetch-Site": "same-origin" });
    expect(answer.status).toBe(200);
    expect(state()).not.toEqual(UNCHANGED);
  });

  it.each([
    ["http://127.0.0.1:<port>", (port: number) => ({ Origin: `http://127.0.0.1:${port}` })],
    ["http://localhost:<port>", (port: number) => ({ Origin: `http://localhost:${port}` })],
    ["no origin, as a program that is not a browser sends it", () => ({})],
  ])("an upload is stored with %s", async (_from, headers) => {
    const answer = await sendAsOperator(app.port, "POST", "/api/upload", NOTE_UPLOAD, headers(app.port));
    expect(answer.status).toBe(200);
    expect(state().files).toHaveLength(2);
  });

  // The ones that carry the app's own port fail on the host or scheme alone.
  it.each([
    "http://127.0.0.1.evil.example",
    "http://127.0.0.1.evil.example:<port>",
    "http://localhost.evil.example",
    "http://localhost.evil.example:<port>",
    "http://evil.example:<port>",
    "http://localhost:<port>@evil.example:<port>",
    "null",
    "ftp://127.0.0.1:<port>",
    "chrome-extension://localhost:<port>",
    "file://",
    // Loopback, but another server on this machine: the apps the agent builds run on such ports.
    "http://127.0.0.1:<other port>",
    "http://localhost",
  ])("the origin %s is not taken for the app's own", async (origin) => {
    const sent = origin.replaceAll("<port>", String(app.port)).replace("<other port>", String(port));
    await expectRefused("POST", "/api/upload", NOTE_UPLOAD, { Origin: sent });
  });
});

/**
 * Shuts this process's way out, and writes down each try. Every client the
 * product has (global fetch, undici under canonicalFetch, http, https, ws)
 * looks a name up or connects a Socket, so both are refused there; global fetch
 * is also replaced, to record the whole URL. Only `allowedPort` on 127.0.0.1,
 * the test's own server, can be reached.
 */
function shutOutboundNetwork(allowedPort: number) {
  const attempts: string[] = [];
  const refuse = (target: string) => {
    attempts.push(target);
    return new Error(`the test shut the outbound network: ${target}`);
  };
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    throw refuse(`fetch ${input instanceof Request ? input.url : String(input)}`);
  });
  vi.spyOn(dns.promises, "lookup").mockImplementation(async (host: string) => { throw refuse(`lookup ${host}`); });
  const connect = Socket.prototype.connect as (this: Socket, ...args: unknown[]) => Socket;
  vi.spyOn(Socket.prototype, "connect").mockImplementation(function (this: Socket, ...args: unknown[]) {
    // node:http and node:net hand over [options, callback] as one argument; others pass options, or a port and a host.
    const first: unknown = Array.isArray(args[0]) ? args[0][0] : args[0];
    const to = (typeof first === "object" ? first : { port: first, host: args[1] }) as { host?: unknown; port?: unknown; path?: unknown };
    if (to.host === "127.0.0.1" && Number(to.port) === allowedPort) return connect.apply(this, args);
    const refusal = refuse(`connect ${String(to.host ?? to.path ?? "localhost")}:${String(to.port)}`);
    // A name that fails to look up: the socket fails as a real one does, before anything is dialed.
    return connect.call(this, { host: "refused.invalid", port: 1, lookup: (_host: string, _options: unknown, done: (error: Error) => void) => done(refusal) });
  } as typeof Socket.prototype.connect);
  return {
    attempts,
    reopen: () => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    },
  };
}

describe("local-only mode in front of the routes", () => {
  let app: RecordingServer;
  let outbound: ReturnType<typeof shutOutboundNetwork>;
  let configBefore: LAXConfig;
  const setLocalOnly = (localOnlyMode: boolean) => setRuntimeConfig({ ...configBefore, localOnlyMode });

  beforeAll(async () => {
    configBefore = getRuntimeConfig();
    app = await startRecordingServer("local-only");
    outbound = shutOutboundNetwork(app.port);
  });
  beforeEach(() => { app.calls.length = 0; });
  afterEach(() => setRuntimeConfig(configBefore));
  afterAll(async () => {
    outbound.reopen();
    await app.close();
  });

  // The names end in .invalid, which no network resolves.
  it("the shut network records and refuses every kind of client", async () => {
    await expect(fetch("https://fetch.invalid/a")).rejects.toThrow("shut the outbound network");
    await expect(canonicalFetch("https://canonical.invalid/b")).rejects.toThrow();
    await expect(new Promise((resolve, reject) => {
      http.get("http://client.invalid:81/c", resolve).on("error", reject);
    })).rejects.toThrow("shut the outbound network");
    const seen = outbound.attempts.splice(0);
    expect(seen).toContain("fetch https://fetch.invalid/a");
    expect(seen).toContain("connect client.invalid:81");
    expect(seen.some((attempt) => attempt.includes("canonical.invalid"))).toBe(true);
  });

  // One or more of each kind localOnlyRouteDecision lists. Let through, each
  // stops at its own checks or at a stand-in, and tries nothing outside.
  const REFUSED: [method: string, path: string, body: string][] = [
    ["POST", "/api/auth/login/paste", "{}"],
    ["GET", "/api/account/status", ""],
    ["GET", "/api/updates/progress", ""],
    ["POST", "/api/updates/phone/start", ""],
    ["POST", "/api/ollama/test-cloud", ""],
    ["POST", "/api/integrations/toggle", '{"id":"github","enabled":true}'],
    ["POST", "/api/mcp/servers", '{"name":""}'],
    ["POST", "/api/sync/push", ""],
    ["POST", "/api/telegram/send", '{"chatId":"1","message":"hi"}'],
    ["POST", "/api/whatsapp/send", '{"to":"1","message":"hi"}'],
    ["POST", "/api/bot-channels/telegram/claim", ""],
  ];

  it.each(REFUSED)("on: %s %s is refused with the reason, and does nothing", async (method, path, body) => {
    setLocalOnly(true);
    const answer = await sendAsOperator(app.port, method, path, body);
    expect({ status: answer.status, body: JSON.parse(answer.body) as unknown, calls: app.calls, outbound: outbound.attempts }).toEqual({
      status: 403,
      body: { error: LOCAL_ONLY_BLOCK_MESSAGE, code: "LOCAL_ONLY" },
      calls: [],
      outbound: [],
    });
  });

  it.each(REFUSED)("off: %s %s is not refused as local-only", async (method, path, body) => {
    setLocalOnly(false);
    const answer = await sendAsOperator(app.port, method, path, body);
    expect(answer.body).not.toContain("LOCAL_ONLY");
    expect(answer.body).not.toContain(LOCAL_ONLY_BLOCK_MESSAGE);
    expect(outbound.attempts).toEqual([]);
  });

  it("on: what stays on this machine still works, reading a connection's settings included", async () => {
    setLocalOnly(true);
    const secret = await sendAsOperator(app.port, "GET", `/api/secrets/${SEEDED_NAME}/reveal`);
    expect(secret).toEqual({ status: 200, body: JSON.stringify({ name: SEEDED_NAME, value: SEEDED_VALUE }) });
    expect((await sendAsOperator(app.port, "POST", "/api/upload", NOTE_UPLOAD)).status).toBe(200);
    expect(readdirSync(app.uploads)).toHaveLength(1);
    expect(await sendAsOperator(app.port, "GET", "/api/integrations")).toEqual({ status: 200, body: "[]" });
    expect(await sendAsOperator(app.port, "GET", "/api/sync/status")).toEqual({ status: 200, body: '{"configured":false}' });
    expect(outbound.attempts).toEqual([]);
  });
});
