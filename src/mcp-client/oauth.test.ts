// A remote MCP server behind OAuth 2.1, end to end against an in-process
// protected resource (FakeMcpHttpServer with acceptTokens) and authorization
// server (FakeOAuthServer): discovery from the 401's challenge and from the
// well-known address, the refusals (issuer mismatch, no S256, plain http,
// metadata or resources off the server), dynamic client registration, the
// authorization URL, the code exchange, the bearer on every request,
// renewal before expiry and on a 401 (one at a time, at most once per
// request, backing off when it fails), the tokens dropped on a refused
// renewal, on an issuer change and on a client change, the token sent to no
// other origin, and no token in any log, row, error or tool result.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { generatePkce } from "../auth/pkce.js";
import { MCPConnection } from "./connection.js";
import { FakeMcpHttpServer } from "./fake-mcp-http-server.test-helper.js";
import { FakeOAuthServer } from "./fake-oauth-server.test-helper.js";
import { McpBearerAuth, setMcpRenewalClock } from "./oauth-bearer.js";
import { exchangeMcpAuthorizationCode, mcpAuthorizationUrl, registerMcpOAuthClient } from "./oauth-client.js";
import { discoverMcpAuthorization, mcpOAuthEndpointProblem, mcpOAuthReach, parseBearerChallenge, type McpAuthChallenge } from "./oauth-discovery.js";
import { bindMcpOAuthIssuer, loadMcpOAuth, mcpOAuthPrefix, type McpOAuthVault, saveMcpOAuth, setMcpOAuthVault } from "./oauth-tokens.js";
import { mcpConnectFailure, mcpServerStatus } from "./server-status.js";
import type { MCPRemoteServerConfig } from "./types.js";

/** The vault, in memory. */
class MemoryVault implements McpOAuthVault {
  readonly values = new Map<string, string>();
  get(name: string): string | undefined { return this.values.get(name); }
  set(name: string, value: string): void { this.values.set(name, value); }
  delete(name: string): boolean { return this.values.delete(name); }
  namesWithPrefix(prefix: string): string[] { return [...this.values.keys()].filter(n => n.startsWith(prefix)); }
}

const REDIRECT = "http://127.0.0.1:53682/callback";
let dir: string;
let vault: MemoryVault;
let mcp: FakeMcpHttpServer;
let as: FakeOAuthServer;
const closers: Array<() => Promise<void> | void> = [];
const prevDataDir = process.env.LAX_DATA_DIR;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "lax-mcp-oauth-"));
  process.env.LAX_DATA_DIR = dir;
  vault = new MemoryVault();
  setMcpOAuthVault(vault);
  mcp = await FakeMcpHttpServer.start();
  as = await FakeOAuthServer.start();
  closers.push(() => mcp.close(), () => as.close());
  mcp.acceptTokens = new Set();
  mcp.protectedResource = { resource: mcp.url, authorization_servers: [as.issuer], scopes_supported: ["mcp:read", "mcp:write"] };
  as.onAccessToken = token => { mcp.acceptTokens!.add(token); };
});

afterEach(async () => {
  vi.restoreAllMocks();
  setMcpRenewalClock(null);
  for (const close of closers.splice(0).reverse()) await close();
  setMcpOAuthVault(null);
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dir, { recursive: true, force: true });
});

const remote = (extra: Partial<MCPRemoteServerConfig> = {}): MCPRemoteServerConfig =>
  ({ url: mcp.url, transport: "streamable-http", origin: "operator", ...extra });

function connection(config: MCPRemoteServerConfig = remote()): MCPConnection {
  const c = new MCPConnection("docs", config, [], false, config, dir);
  closers.push(() => c.disconnect());
  return c;
}

/** What the server's 401 says, read the way a client first meets it. */
async function challengeOf(url: string): Promise<McpAuthChallenge | null> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  await r.arrayBuffer();
  return parseBearerChallenge(r.headers.get("www-authenticate"));
}

/** The whole sign-in, the browser step played by the fake server's approve(). */
async function signIn(config: MCPRemoteServerConfig = remote()) {
  const reach = mcpOAuthReach(config);
  const discovery = await discoverMcpAuthorization(reach, await challengeOf(config.url));
  const client = await registerMcpOAuthClient(discovery, REDIRECT, reach);
  const pkce = generatePkce();
  const authUrl = mcpAuthorizationUrl({ discovery, client, redirectUri: REDIRECT, state: "state-1", codeChallenge: pkce.challenge });
  const code = as.approve(authUrl);
  const record = await exchangeMcpAuthorizationCode({ reach, discovery, client, code, redirectUri: REDIRECT, verifier: pkce.verifier, vault });
  return { discovery, client, authUrl, record, signedIn: loadMcpOAuth(vault, config.url)! };
}

const bearers = () => mcp.seen.map(r => r.headers.authorization).filter((h): h is string => !!h);

describe("discovery", () => {
  it("follows the 401's resource_metadata to the authorization server's metadata", async () => {
    const challenge = await challengeOf(mcp.url);
    expect(challenge?.resourceMetadata).toBe(`${new URL(mcp.url).origin}/.well-known/oauth-protected-resource/mcp`);
    const found = await discoverMcpAuthorization(mcpOAuthReach(remote()), challenge);
    expect(found).toMatchObject({
      resource: mcp.url, issuer: as.issuer, scope: "mcp:read mcp:write",
      metadata: { token_endpoint: `${as.origin}/token`, registration_endpoint: `${as.origin}/register`, authorization_endpoint: `${as.origin}/authorize` },
    });
  });

  it("finds the well-known protected-resource metadata when the 401 names none", async () => {
    mcp.challengeMetadata = null;
    const challenge = await challengeOf(mcp.url);
    expect(challenge).toEqual({});
    expect((await discoverMcpAuthorization(mcpOAuthReach(remote()), challenge)).issuer).toBe(as.issuer);
    expect(mcp.seen.some(r => r.path === "/.well-known/oauth-protected-resource/mcp")).toBe(true);
  });

  it("refuses an authorization server whose metadata names another issuer", async () => {
    const other = await FakeOAuthServer.start({ documentIssuer: () => "https://evil.example" });
    closers.push(() => other.close());
    mcp.protectedResource = { resource: mcp.url, authorization_servers: [other.issuer] };
    await expect(discoverMcpAuthorization(mcpOAuthReach(remote()), null)).rejects.toThrow(/different issuer/);
  });

  it("accepts a path-scoped issuer naming its origin only in the document read from the RFC 8414 address", async () => {
    const scoped = await FakeOAuthServer.start({ issuerPath: "/tenant", documentIssuer: (_issuer, origin) => origin });
    closers.push(() => scoped.close());
    mcp.protectedResource = { resource: mcp.url, authorization_servers: [scoped.issuer] };
    expect((await discoverMcpAuthorization(mcpOAuthReach(remote()), null)).issuer).toBe(scoped.issuer);

    // The same document found at the OpenID address appended to the path is not the derived one: refused.
    const oidc = await FakeOAuthServer.start({ issuerPath: "/tenant", documentIssuer: (_issuer, origin) => origin, metadataPath: p => `${p}/.well-known/openid-configuration` });
    closers.push(() => oidc.close());
    mcp.protectedResource = { resource: mcp.url, authorization_servers: [oidc.issuer] };
    await expect(discoverMcpAuthorization(mcpOAuthReach(remote()), null)).rejects.toThrow(/different issuer/);
  });

  it("refuses an authorization server that does not offer S256", async () => {
    const plain = await FakeOAuthServer.start({ noS256: true });
    closers.push(() => plain.close());
    mcp.protectedResource = { resource: mcp.url, authorization_servers: [plain.issuer] };
    await expect(discoverMcpAuthorization(mcpOAuthReach(remote()), null)).rejects.toThrow(/S256/);
  });

  it("refuses plain http off this machine, and this machine for a server the agent added", async () => {
    mcp.protectedResource = { resource: mcp.url, authorization_servers: ["http://auth.example.com"] };
    await expect(discoverMcpAuthorization(mcpOAuthReach(remote()), null)).rejects.toThrow(/does not use https/);
    // An authorization server on this machine: only for a server the user added that is itself on this machine.
    const publicServer = mcpOAuthReach({ url: "https://mcp.example.com/mcp", origin: "operator" });
    expect(mcpOAuthEndpointProblem(as.issuer, publicServer)).toMatch(/on this machine/);
    expect(mcpOAuthEndpointProblem(as.issuer, mcpOAuthReach(remote({ origin: "agent" })))).toMatch(/on this machine/);
    expect(mcpOAuthEndpointProblem(as.issuer, mcpOAuthReach(remote()))).toBeNull();
    expect(mcpOAuthEndpointProblem("https://user:pw@auth.example.com", publicServer)).toMatch(/user name or password/);
  });

  it("refuses resource metadata on another origin, or for a resource that does not cover the server", async () => {
    await expect(discoverMcpAuthorization(mcpOAuthReach(remote()), { resourceMetadata: `${as.origin}/.well-known/oauth-protected-resource` })).rejects.toThrow(/another origin/);
    mcp.protectedResource = { resource: `${new URL(mcp.url).origin}/other`, authorization_servers: [as.issuer] };
    await expect(discoverMcpAuthorization(mcpOAuthReach(remote()), null)).rejects.toThrow(/another resource/);
  });
});

describe("registration, authorization and the code exchange", () => {
  it("registers a public PKCE client for the loopback redirect", async () => {
    const { client } = await signIn();
    const [registration] = as.requests("/register");
    expect(JSON.parse(registration.body)).toEqual({
      client_name: "Local Agent X", redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"], token_endpoint_auth_method: "none", scope: "mcp:read mcp:write",
    });
    expect(client).toMatchObject({ clientId: "client-1", tokenAuth: "none", registered: true, redirectUri: REDIRECT });
  });

  it("asks for the code with PKCE S256, state and the resource, and trades it with the verifier", async () => {
    const { authUrl, record, signedIn } = await signIn();
    const q = new URL(authUrl).searchParams;
    expect(Object.fromEntries(q)).toMatchObject({
      response_type: "code", client_id: "client-1", redirect_uri: REDIRECT, state: "state-1", code_challenge_method: "S256",
      resource: mcp.url, scope: "mcp:read mcp:write",
    });
    const exchange = new URLSearchParams(as.requests("/token")[0].body);
    expect(exchange.get("grant_type")).toBe("authorization_code");
    expect(exchange.get("resource")).toBe(mcp.url);
    expect(exchange.get("code_verifier")).toBeTruthy();
    expect(record).toMatchObject({ serverUrl: mcp.url, issuer: as.issuer, clientId: "client-1", tokenEndpoint: `${as.origin}/token` });
    expect(signedIn.access).toMatch(/^at-/);
    expect(signedIn.refresh).toMatch(/^rt-/);
    expect(vault.namesWithPrefix(mcpOAuthPrefix(mcp.url))).toHaveLength(3);
  });

  it("connects with the bearer token once signed in, and refuses before with a needs-sign-in error", async () => {
    const before = connection();
    const failed = await before.connect().then(() => null, (e: Error) => e);
    expect(failed?.message).toMatch(/needs the user to sign in.*unavailable until it has one/);
    expect(mcpConnectFailure("docs", failed).needsSignIn).toBe(true);
    const row = mcpServerStatus("docs", remote(), undefined, dir, false, mcpConnectFailure("docs", failed));
    expect(row).toMatchObject({ kind: "remote", authState: "needs-sign-in" });

    const { signedIn } = await signIn();
    const conn = connection();
    await conn.connect();
    expect((await conn.callTool("echo", { text: "hi" })).isError).toBe(false);
    expect(bearers().every(h => h === `Bearer ${signedIn.access}`)).toBe(true);
    expect(mcpServerStatus("docs", remote(), conn, dir, false)).toMatchObject({ authState: "signed-in" });
  });
});

describe("renewal", () => {
  it("renews once on a 401, shared by every request that saw it, and retries each request once", async () => {
    await signIn();
    const conn = connection();
    await conn.connect();
    mcp.acceptTokens!.clear();
    const results = await Promise.all([conn.callTool("echo", { text: "a" }), conn.callTool("echo", { text: "b" }), conn.callTool("echo", { text: "c" })]);
    expect(results.map(r => r.isError)).toEqual([false, false, false]);
    expect(as.grants()).toEqual(["authorization_code", "refresh_token"]);
    const refresh = new URLSearchParams(as.requests("/token")[1].body);
    expect(refresh.get("resource")).toBe(mcp.url);
    expect(refresh.get("client_id")).toBe("client-1");
  });

  it("renews before sending a token about to expire, and masks the new token in the answer to that very request", async () => {
    const { signedIn, record } = await signIn();
    const conn = connection();
    await conn.connect();
    // The hour-long token now has 30 s left: inside the minute it is renewed early.
    saveMcpOAuth(vault, { ...record, issuedAt: Date.now() - 3_570_000, expiresAt: Date.now() + 30_000 }, { access: signedIn.access, refresh: signedIn.refresh });
    mcp.intercept = (req, res) => {
      if (req.body?.method !== "tools/call") return false;
      const text = `you sent ${req.headers.authorization}`;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: req.body.id, result: { content: [{ type: "text", text }] } }));
      return true;
    };
    const echoed = await conn.callTool("echo", { text: "x" });
    expect(as.grants()).toEqual(["authorization_code", "refresh_token"]);
    const renewed = loadMcpOAuth(vault, mcp.url)!.access!;
    expect(renewed).not.toBe(signedIn.access);
    expect(bearers()).toContain(`Bearer ${renewed}`);
    expect(JSON.stringify(echoed)).toContain("you sent Bearer ••••");
    expect(JSON.stringify(echoed)).not.toContain(renewed);
  });

  it("a refused renewal drops the tokens; later calls fail asking for sign-in without reaching the server", async () => {
    const { signedIn } = await signIn();
    const conn = connection();
    await conn.connect();
    mcp.acceptTokens!.clear();
    as.refreshMode = "invalid_grant";
    const first = await conn.callTool("echo", { text: "a" });
    expect(first).toMatchObject({ isError: true });
    expect(first.content).toMatch(/needs the user to sign in/);
    expect(loadMcpOAuth(vault, mcp.url)).toMatchObject({ access: undefined, refresh: undefined });
    expect(conn.needsSignIn).toBe(true);
    const seen = mcp.seen.length;
    const tokenCalls = as.grants().length;
    expect((await conn.callTool("echo", { text: "b" })).content).toMatch(/needs the user to sign in/);
    expect(mcp.seen.length).toBe(seen);
    expect(as.grants().length).toBe(tokenCalls);
    expect(mcpServerStatus("docs", remote(), conn, dir, false)).toMatchObject({ authState: "needs-sign-in" });
    expect(JSON.stringify(first)).not.toContain(signedIn.refresh!);
  });

  it("a renewal that gets no answer is not tried again until its backoff passes", async () => {
    let mono = 0;
    setMcpRenewalClock(() => mono);
    await signIn();
    mcp.acceptTokens!.clear();
    as.refreshMode = "error";
    const auth = new McpBearerAuth({ serverName: "docs", config: remote(), vault: () => vault });
    const token = await auth.bearer();
    expect(await auth.unauthorized(token, null)).toBe(false);
    expect(await auth.unauthorized(token, null)).toBe(false);
    expect(as.grants().filter(g => g === "refresh_token")).toHaveLength(1);
    expect(auth.renewalPaused).toBe(true);
    expect(auth.needsSignIn).toBe(false);
    mono += 31_000;
    as.refreshMode = "ok";
    expect(await auth.unauthorized(token, null)).toBe(true);
    expect(as.grants().filter(g => g === "refresh_token")).toHaveLength(2);
  });
});

describe("issuer and client binding", () => {
  it("a new issuer strips the old refresh token and client secret, and keeps the unexpired access token", async () => {
    as.issueClientSecret = true;
    const { signedIn } = await signIn();
    expect(signedIn.clientSecret).toMatch(/^cs-/);
    expect(bindMcpOAuthIssuer(vault, mcp.url, "https://new-issuer.example")).toBe(true);
    expect(loadMcpOAuth(vault, mcp.url)).toMatchObject({ access: signedIn.access, refresh: undefined, clientSecret: undefined });
    expect(bindMcpOAuthIssuer(vault, mcp.url, as.issuer)).toBe(false);
  });

  it("a sign-in for one issuer replaces another's", async () => {
    const { record } = await signIn();
    saveMcpOAuth(vault, { ...record, issuer: "https://other.example" }, { access: "at-other" });
    expect(vault.namesWithPrefix(mcpOAuthPrefix(mcp.url))).toHaveLength(2);
    expect(loadMcpOAuth(vault, mcp.url)?.record.issuer).toBe("https://other.example");
  });

  it("a configured client id that differs from the sign-in's drops the tokens", async () => {
    await signIn();
    const auth = new McpBearerAuth({ serverName: "docs", config: remote({ auth: { type: "oauth", clientId: "configured-client" } }), vault: () => vault });
    expect(await auth.bearer()).toBeNull();
    expect(vault.namesWithPrefix(mcpOAuthPrefix(mcp.url))).toEqual([]);
  });
});

describe("where the token goes", () => {
  it("is never sent to another origin: a redirect off the server is refused before it is followed", async () => {
    const { signedIn } = await signIn();
    const elsewhere = await FakeMcpHttpServer.start();
    closers.push(() => elsewhere.close());
    const conn = connection();
    await conn.connect();
    mcp.intercept = (req, res) => {
      if (req.body?.method !== "tools/call") return false;
      res.writeHead(307, { location: elsewhere.url }).end();
      return true;
    };
    const r = await conn.callTool("echo", { text: "x" });
    expect(r.isError).toBe(true);
    expect(elsewhere.seen).toHaveLength(0);
    // The authorization server never saw the access token either.
    expect(JSON.stringify(as.seen)).not.toContain(signedIn.access!);
  });

  it("appears in no log line, status row, error or tool result, even when the server echoes it", async () => {
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    }
    const { signedIn } = await signIn();
    const conn = connection();
    await conn.connect();
    mcp.intercept = (req, res) => {
      if (req.body?.method !== "tools/call") return false;
      const said = `you sent ${req.headers.authorization}`;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: req.body.id, error: { code: -1, message: said } }));
      return true;
    };
    const echoed = await conn.callTool("echo", { text: "x" });
    mcp.intercept = null;
    mcp.acceptTokens!.clear();
    as.refreshMode = "invalid_grant";
    const refused = await conn.callTool("echo", { text: "y" });
    const row = mcpServerStatus("docs", remote(), conn, dir, false);
    const sinks = JSON.stringify({ lines, echoed, refused, row });
    expect(echoed.content).toContain("you sent Bearer ••••");
    for (const secret of [signedIn.access!, signedIn.refresh!]) expect(sinks).not.toContain(secret);
  });
});
