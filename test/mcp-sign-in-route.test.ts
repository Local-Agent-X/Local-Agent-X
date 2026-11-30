// Signing in to a remote MCP server through the Settings routes, end to end
// against an in-process protected resource and authorization server: only
// the operator may start, finish, read or end a sign-in; a server asking for
// one shows needs-sign-in; Sign in hands back the browser address, and the
// browser's redirect (or the pasted address) keeps the sign-in, reconnects
// the server and tells open tabs; Sign out forgets every token and tells them
// too.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MCPManager, setSecretDestinationCheck, setSecretLookup } from "../src/mcp-client/index.js";
import { FakeMcpHttpServer, realUntil } from "../src/mcp-client/fake-mcp-http-server.test-helper.js";
import { FakeOAuthServer } from "../src/mcp-client/fake-oauth-server.test-helper.js";
import { cancelMcpSignIn } from "../src/mcp-client/oauth-login.js";
import { mcpOAuthPrefix, type McpOAuthVault, setMcpOAuthVault } from "../src/mcp-client/oauth-tokens.js";
import type { MCPRemoteServerStatus } from "../src/mcp-client/server-status.js";
import { handleMcpServerRoutes } from "../src/routes/mcp-servers.js";
import type { Role } from "../src/rbac.js";
import type { ServerContext } from "../src/server-context.js";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";

class MemoryVault implements McpOAuthVault {
  readonly values = new Map<string, string>();
  get(name: string): string | undefined { return this.values.get(name); }
  set(name: string, value: string): void { this.values.set(name, value); }
  delete(name: string): boolean { return this.values.delete(name); }
  namesWithPrefix(prefix: string): string[] { return [...this.values.keys()].filter(n => n.startsWith(prefix)); }
}

let dataDir: string;
let mgr: MCPManager;
let mcp: FakeMcpHttpServer;
let as: FakeOAuthServer;
let vault: MemoryVault;
let broadcasts: unknown[];
let serversChanged: number;
const prevDataDir = process.env.LAX_DATA_DIR;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), "lax-mcp-sign-in-route-"));
  process.env.LAX_DATA_DIR = dataDir;
  writeFileSync(join(dataDir, "mcp.json"), JSON.stringify({ servers: {} }));
  mgr = MCPManager.getInstance(dataDir);
  mgr.setOnServersChanged(() => { serversChanged++; });
});

afterAll(() => {
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(async () => {
  broadcasts = [];
  serversChanged = 0;
  vault = new MemoryVault();
  setMcpOAuthVault(vault);
  setSecretLookup(() => undefined);
  setSecretDestinationCheck(null);
  mcp = await FakeMcpHttpServer.start();
  as = await FakeOAuthServer.start();
  mcp.acceptTokens = new Set();
  mcp.protectedResource = { resource: mcp.url, authorization_servers: [as.issuer] };
  as.onAccessToken = token => { mcp.acceptTokens!.add(token); };
  mgr.addServer("docs", { url: mcp.url, transport: "streamable-http", origin: "operator", disabled: false });
  await mgr.connectAll();
});

afterEach(async () => {
  cancelMcpSignIn("docs");
  mgr.removeServer("docs");
  setMcpOAuthVault(null);
  await mcp.close();
  await as.close();
});

async function call(method: string, path: string, role: Role, body?: unknown) {
  const cap = mockResponse();
  const ctx = { dataDir, broadcastAll: (e: unknown) => { broadcasts.push(e); } } as unknown as ServerContext;
  const url = new URL(`http://test${path}`);
  const handled = await handleMcpServerRoutes(method, url, mockJsonRequest(body ?? {}), cap.res, ctx, role);
  return { handled, status: cap.status, body: JSON.parse(cap.body || "{}") as Record<string, unknown> };
}

const row = () => mgr.getServers().find(s => s.name === "docs") as MCPRemoteServerStatus;
const CHANGED = { type: "settings_changed", settings: { mcpServers: true } };

/** The browser: approve at the authorization server and follow its redirect back. */
async function approveInBrowser(authUrl: string): Promise<number> {
  const back = new URL(new URL(authUrl).searchParams.get("redirect_uri")!);
  back.searchParams.set("code", as.approve(authUrl));
  back.searchParams.set("state", new URL(authUrl).searchParams.get("state")!);
  const r = await fetch(back);
  await r.text();
  return r.status;
}

describe("who may sign in", () => {
  it("only the operator: the agent and any other role are refused before anything is reached", async () => {
    for (const role of ["agent", "user", "readonly"] as Role[]) {
      for (const [method, path] of [["POST", "/api/mcp/servers/sign-in"], ["POST", "/api/mcp/servers/sign-in/paste"], ["POST", "/api/mcp/servers/sign-out"], ["GET", "/api/mcp/servers/sign-in/status?name=docs"]]) {
        const r = await call(method, path, role, { name: "docs", url: "x" });
        expect(r.status).toBe(403);
        expect(String(r.body.error)).toMatch(/Only the user signs in/);
      }
    }
    expect(as.seen).toHaveLength(0);
    expect(broadcasts).toEqual([]);
  });

  it("a server that is not a usable remote entry has no sign-in", async () => {
    mgr.addServer("local", { command: "npx", args: ["x"], disabled: true, executionMode: "sandboxed" });
    expect((await call("POST", "/api/mcp/servers/sign-in", "operator", { name: "local" })).status).toBe(404);
    expect((await call("POST", "/api/mcp/servers/sign-in", "operator", { name: "nope" })).status).toBe(404);
    expect((await call("POST", "/api/mcp/servers/sign-out", "operator", { name: "local" })).status).toBe(404);
    mgr.removeServer("local");
  });
});

describe("signing in", () => {
  it("shows needs-sign-in, hands back the browser address, and connects once the browser comes back", async () => {
    expect(row()).toMatchObject({ connected: false, authState: "needs-sign-in" });
    const started = await call("POST", "/api/mcp/servers/sign-in", "operator", { name: "docs" });
    expect(started.status).toBe(200);
    expect(started.body.mode).toBe("browser");
    expect(String(started.body.authUrl)).toContain(`${as.origin}/authorize?`);
    expect(broadcasts).toContainEqual(CHANGED);
    expect((await call("GET", "/api/mcp/servers/sign-in/status?name=docs", "operator")).body).toMatchObject({ status: "waiting" });

    expect(await approveInBrowser(String(started.body.authUrl))).toBe(200);
    expect((await call("GET", "/api/mcp/servers/sign-in/status?name=docs", "operator")).body).toMatchObject({ status: "done" });
    expect(row()).toMatchObject({ connected: true, authState: "signed-in", toolCount: 1 });
    expect(serversChanged).toBeGreaterThan(0);
    // Nothing in the row is a token.
    for (const name of vault.namesWithPrefix(mcpOAuthPrefix(mcp.url))) {
      const value = vault.get(name)!;
      if (!name.endsWith("_RECORD")) expect(JSON.stringify(mgr.getServers())).not.toContain(value);
    }
  });

  it("finishes from a pasted address, refusing one from another sign-in", async () => {
    const started = await call("POST", "/api/mcp/servers/sign-in", "operator", { name: "docs" });
    const authUrl = String(started.body.authUrl);
    const back = new URL(new URL(authUrl).searchParams.get("redirect_uri")!);
    back.searchParams.set("code", as.approve(authUrl));
    back.searchParams.set("state", "from-somewhere-else");
    broadcasts = [];
    const wrong = await call("POST", "/api/mcp/servers/sign-in/paste", "operator", { name: "docs", url: back.href });
    expect(wrong.status).toBe(400);
    expect(broadcasts).toEqual([]);
    back.searchParams.set("state", new URL(authUrl).searchParams.get("state")!);
    const right = await call("POST", "/api/mcp/servers/sign-in/paste", "operator", { name: "docs", url: back.href });
    expect(right).toMatchObject({ status: 200, body: { ok: true } });
    expect(broadcasts).toContainEqual(CHANGED);
    expect(row()).toMatchObject({ connected: true, authState: "signed-in" });
    expect(as.grants()).toEqual(["authorization_code"]);
  });

  it("signing out forgets every token, reconnects without them, and tells open tabs", async () => {
    const started = await call("POST", "/api/mcp/servers/sign-in", "operator", { name: "docs" });
    await approveInBrowser(String(started.body.authUrl));
    await realUntil(() => expect(row().connected).toBe(true));
    broadcasts = [];
    const out = await call("POST", "/api/mcp/servers/sign-out", "operator", { name: "docs" });
    expect(out).toMatchObject({ status: 200, body: { ok: true, name: "docs" } });
    expect(vault.namesWithPrefix(mcpOAuthPrefix(mcp.url))).toEqual([]);
    expect(broadcasts).toContainEqual(CHANGED);
    expect(row()).toMatchObject({ connected: false, authState: "needs-sign-in" });
  });

  it("a server on the older HTTP+SSE transport, whose POST is refused before any token is checked, shows needs-sign-in and connects over sse once signed in", async () => {
    const legacy = await FakeMcpHttpServer.start({ legacySse: true, legacyPostBeforeAuth: true });
    try {
      legacy.acceptTokens = new Set();
      legacy.protectedResource = { resource: legacy.url, authorization_servers: [as.issuer] };
      as.onAccessToken = token => { legacy.acceptTokens!.add(token); };
      mgr.addServer("legacy", { url: legacy.url, transport: "auto", origin: "operator", disabled: false });
      await mgr.connectAll();
      const legacyRow = () => mgr.getServers().find(s => s.name === "legacy") as MCPRemoteServerStatus;
      expect(legacyRow()).toMatchObject({ connected: false, authState: "needs-sign-in" });
      legacy.seen.length = 0;
      const started = await call("POST", "/api/mcp/servers/sign-in", "operator", { name: "legacy" });
      expect(started.status).toBe(200);
      // Its challenge came from the event stream's GET.
      expect(legacy.seen.some(r => r.method === "GET" && !r.headers.authorization)).toBe(true);
      expect(await approveInBrowser(String(started.body.authUrl))).toBe(200);
      expect(legacyRow()).toMatchObject({ connected: true, authState: "signed-in", connectedTransport: "sse" });
    } finally {
      cancelMcpSignIn("legacy");
      mgr.removeServer("legacy");
      await legacy.close();
    }
  });

  it("saving the entry with another address forgets the old address's sign-in, unless another entry still uses it", async () => {
    const started = await call("POST", "/api/mcp/servers/sign-in", "operator", { name: "docs" });
    await approveInBrowser(String(started.body.authUrl));
    const kept = () => vault.namesWithPrefix(mcpOAuthPrefix(mcp.url)).length;
    expect(kept()).toBeGreaterThan(0);
    mgr.addServer("docs-copy", { url: mcp.url, transport: "streamable-http", origin: "operator", disabled: true });
    mgr.addServer("docs", { url: "https://moved.example.com/mcp", transport: "streamable-http", origin: "operator", disabled: true });
    expect(kept()).toBeGreaterThan(0);
    mgr.addServer("docs-copy", { url: "https://elsewhere.example.com/mcp", transport: "streamable-http", origin: "operator", disabled: true });
    expect(kept()).toBe(0);
    mgr.removeServer("docs-copy");
  });

  it("removing the server forgets its sign-in too", async () => {
    const started = await call("POST", "/api/mcp/servers/sign-in", "operator", { name: "docs" });
    await approveInBrowser(String(started.body.authUrl));
    expect(vault.namesWithPrefix(mcpOAuthPrefix(mcp.url)).length).toBeGreaterThan(0);
    mgr.removeServer("docs");
    expect(vault.namesWithPrefix(mcpOAuthPrefix(mcp.url))).toEqual([]);
  });
});
