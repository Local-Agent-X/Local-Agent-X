// The edges of a remote MCP server's sign-in, against the same in-process
// protected resource and authorization server as oauth.test.ts:
// - a server on the older HTTP+SSE transport behind OAuth reads as needing a
//   sign-in, over `sse` and over `auto` (whose POST is refused before any
//   token is checked), and connects once signed in;
// - an authorization server on a private, link-local or metadata address is
//   refused in this client's words for a server elsewhere, and a
//   local-network refusal is never reworded as the strict allowlist's;
// - a 401 to a server reached with a static key keeps its old meaning;
// - renewals are bounded over time (a renewed token refused at once, or
//   within 30 s of its renewal on the monotonic clock, backs off; three in a
//   row need a sign-in; at most six that a 401 asks for or whose token is
//   refused at once per address in ten minutes, even from a server that
//   takes each token once under a ping flood, its tokens long-lived or
//   short; either need for a sign-in sticks through a 2xx until a sign-in
//   or sign-out, which starts over every live connection to the address,
//   its line written once; the backoff and the one-minute hold are on the
//   monotonic clock too), a short-lived token is not renewed before every
//   request, and one the server keeps taking is renewed for as long as it
//   runs;
// - a request that went out with no token, the kept one expired and not
//   renewable, is not sent again with none;
// - one renewal per server address, and a refused one that another renewal
//   overtook keeps the sign-in;
// - the token endpoint's text is quoted only as a registered error code, a
//   refusal only of a gone grant drops the tokens, and a configured client
//   secret it echoes reaches no sink.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { generatePkce } from "../auth/pkce.js";
import { isAppHeldSecretName } from "../secrets.js";
import { strictWebAccessRefusedHost } from "../security/layer/index.js";
import { PRIVATE_ADDRESS_WAY_OUT } from "../security/layer/ip-classification.js";
import { localNetworkDecision } from "../security/layer/local-network-grant.js";
import { EgressRedirectBlocked } from "../tools/web-egress.js";
import { MCPConnection } from "./connection.js";
import { FakeMcpHttpServer, realSleep } from "./fake-mcp-http-server.test-helper.js";
import { FakeOAuthServer } from "./fake-oauth-server.test-helper.js";
import { forgetMcpRenewals, McpBearerAuth, setMcpRenewalClock } from "./oauth-bearer.js";
import { configuredMcpOAuthClient, exchangeMcpAuthorizationCode, mcpAuthorizationUrl, type McpOAuthClient, registerMcpOAuthClient } from "./oauth-client.js";
import {
  assertMcpOAuthEgress, discoverMcpAuthorization, mcpOAuthEndpointProblem, mcpOAuthFetchOptions, mcpOAuthReach, mcpOAuthRequestError, parseBearerChallenge,
  strictWebAccessMessage, type McpAuthChallenge,
} from "./oauth-discovery.js";
import { loadMcpOAuth, mcpOAuthPrefix, type McpOAuthVault, saveMcpOAuth, setMcpOAuthVault } from "./oauth-tokens.js";
import { mcpConnectFailure, mcpServerStatus } from "./server-status.js";
import type { MCPRemoteServerConfig } from "./types.js";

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
let as: FakeOAuthServer;
const closers: Array<() => Promise<void> | void> = [];
const prevDataDir = process.env.LAX_DATA_DIR;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "lax-mcp-oauth-limits-"));
  process.env.LAX_DATA_DIR = dir;
  vault = new MemoryVault();
  setMcpOAuthVault(vault);
  as = await FakeOAuthServer.start();
  closers.push(() => as.close());
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setMcpRenewalClock(null);
  for (const close of closers.splice(0).reverse()) await close();
  setMcpOAuthVault(null);
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dir, { recursive: true, force: true });
});

/** A protected MCP server whose tokens the fake authorization server issues. */
async function protectedServer(opts: ConstructorParameters<typeof FakeMcpHttpServer>[0] = {}): Promise<FakeMcpHttpServer> {
  const mcp = await FakeMcpHttpServer.start(opts);
  closers.push(() => mcp.close());
  mcp.acceptTokens = new Set();
  mcp.protectedResource = { resource: mcp.url, authorization_servers: [as.issuer] };
  as.onAccessToken = token => { mcp.acceptTokens!.add(token); };
  return mcp;
}

function connection(config: MCPRemoteServerConfig): MCPConnection {
  const c = new MCPConnection("docs", config, [], false, config, dir);
  closers.push(() => c.disconnect());
  return c;
}

/** What the server's 401 says to a request of `method` (a GET is the HTTP+SSE stream's). */
async function challengeOf(url: string, method: "POST" | "GET"): Promise<McpAuthChallenge | null> {
  const r = method === "POST"
    ? await fetch(url, { method, headers: { "content-type": "application/json" }, body: "{}" })
    : await fetch(url, { headers: { accept: "text/event-stream" } });
  await r.body?.cancel();
  return parseBearerChallenge(r.headers.get("www-authenticate"));
}

/** The whole sign-in, the browser step played by the fake server's approve(). */
async function signIn(config: MCPRemoteServerConfig, challenge: McpAuthChallenge | null, client?: (d: Awaited<ReturnType<typeof discoverMcpAuthorization>>) => McpOAuthClient) {
  const reach = mcpOAuthReach(config);
  const discovery = await discoverMcpAuthorization(reach, challenge);
  const c = client ? client(discovery) : await registerMcpOAuthClient(discovery, REDIRECT, reach);
  const pkce = generatePkce();
  const code = as.approve(mcpAuthorizationUrl({ discovery, client: c, redirectUri: REDIRECT, state: "s", codeChallenge: pkce.challenge }));
  const record = await exchangeMcpAuthorizationCode({ reach, discovery, client: c, code, redirectUri: REDIRECT, verifier: pkce.verifier, vault });
  return { record, discovery, client: c, signedIn: loadMcpOAuth(vault, config.url)! };
}

const refreshGrants = (): number => as.grants().filter(g => g === "refresh_token").length;

describe("a server on the older HTTP+SSE transport behind OAuth", () => {
  for (const transport of ["sse", "auto"] as const) {
    it(`over ${transport}, reads as needing sign-in, then connects over sse once signed in`, async () => {
      const mcp = await protectedServer({ legacySse: true, legacyPostBeforeAuth: transport === "auto" });
      const config: MCPRemoteServerConfig = { url: mcp.url, transport, origin: "operator" };
      const failed = await connection(config).connect().then(() => null, (e: Error) => e);
      expect(failed?.message).toMatch(/needs the user to sign in/);
      expect(mcpConnectFailure("docs", failed).needsSignIn).toBe(true);
      expect(mcpServerStatus("docs", config, undefined, dir, false, mcpConnectFailure("docs", failed))).toMatchObject({ authState: "needs-sign-in" });

      // The challenge arrives on the event stream's GET, where such a server checks the token.
      await signIn(config, await challengeOf(mcp.url, "GET"));
      const conn = connection(config);
      await conn.connect();
      expect(conn.remoteWire).toBe("sse");
      expect((await conn.callTool("echo", { text: "hi" })).isError).toBe(false);
      expect(mcpServerStatus("docs", config, conn, dir, false)).toMatchObject({ connected: true, authState: "signed-in", connectedTransport: "sse" });
    });
  }
});

describe("an authorization server on a private network", () => {
  const publicServer = mcpOAuthReach({ url: "https://mcp.example.com/mcp", origin: "operator" });

  it("is refused for a server elsewhere, in this client's words, never naming the address or offering to allow it", async () => {
    for (const issuer of ["https://169.254.169.254", "https://10.1.2.3/tenant", "https://[fe80::1]", "https://nas.local"]) {
      expect(mcpOAuthEndpointProblem(issuer, publicServer)).toMatch(/private network/);
    }
    for (const reserved of ["https://0.0.0.0", "https://192.0.2.10", "https://[ff02::1]"]) {
      expect(mcpOAuthEndpointProblem(reserved, publicServer)).toMatch(/reserved address/);
    }
    expect(mcpOAuthEndpointProblem("https://auth.example.com", publicServer)).toBeNull();

    const mcp = await protectedServer();
    mcp.protectedResource = { resource: mcp.url, authorization_servers: ["https://169.254.169.254"] };
    const failed = await discoverMcpAuthorization(mcpOAuthReach({ url: mcp.url, origin: "operator" }), null).then(() => null, (e: Error) => e);
    expect(failed?.message).toMatch(/private network/);
    expect(failed?.message).not.toMatch(/169\.254|Allow|Web access/);
  });

  // An approved server on the home network (the agent's add included) signs in at its own origin, reached as its transport reaches it.
  it("is the server's own origin for any approved server on the local network, and no other address there", async () => {
    const agentLan = mcpOAuthReach({ url: "https://10.1.2.3/mcp", origin: "agent" });
    expect(mcpOAuthEndpointProblem("https://10.1.2.3/token", agentLan)).toBeNull();
    expect(mcpOAuthEndpointProblem("https://10.1.2.3:8443/token", agentLan)).toMatch(/private network/);
    expect(mcpOAuthEndpointProblem("http://10.1.2.3/token", agentLan)).toMatch(/https/);
    expect(mcpOAuthFetchOptions("https://10.1.2.3/token", agentLan).allowPrivateOrigin).toBe("https://10.1.2.3/mcp");
    await expect(assertMcpOAuthEgress("https://10.1.2.3/token", agentLan)).resolves.toBeUndefined();
    await expect(assertMcpOAuthEgress("https://10.1.2.4/token", agentLan)).rejects.toThrow(/on your local network/);
    await expect(assertMcpOAuthEgress("https://10.1.2.3/token")).rejects.toThrow(/on your local network/);

    // A public name keeps the DNS-rebinding refusal unless the user added it in Settings, and a catalog vendor's always does.
    const publicName = (origin: "agent" | "operator", url = "https://mcp.home.example/mcp") =>
      mcpOAuthFetchOptions(`${new URL(url).origin}/token`, mcpOAuthReach({ url, origin })).allowPrivateOrigin;
    expect(publicName("agent")).toBeUndefined();
    expect(publicName("operator")).toBe("https://mcp.home.example/mcp");
    expect(publicName("operator", "https://mcp.notion.com/mcp")).toBeUndefined();
  });

  it("may be tried for a server the user added on such a network, and the policy's refusal is told in the user's words", () => {
    const lanServer = mcpOAuthReach({ url: "https://10.1.2.3/mcp", origin: "operator" });
    expect(mcpOAuthEndpointProblem("https://10.1.2.4/auth", lanServer)).toBeNull();
    expect(mcpOAuthEndpointProblem("http://10.1.2.4/auth", lanServer)).toMatch(/https/);
    expect(mcpOAuthEndpointProblem("https://10.1.2.4/auth", mcpOAuthReach({ url: "https://10.1.2.3/mcp", origin: "agent" }))).toMatch(/private network/);

    // The policy's own text is written for the agent ("tell them which device you need"); Settings shows the user's.
    for (const host of ["169.254.169.254", "10.1.2.4"]) {
      const decision = localNetworkDecision(host, new Set())!;
      const said = mcpOAuthRequestError(new EgressRedirectBlocked(`https://${host}/token`, decision.reason, decision.action), `https://${host}/token`).message;
      expect(said).not.toMatch(/allows only the sites you listed/);
      expect(said).not.toContain(decision.reason);
      expect(said).not.toMatch(/tell them|the user can|Blocked:/i);
      expect(said).toContain(`allow ${host} in Settings → Security → Web access, then sign in again`);
    }
    const metadata = localNetworkDecision("169.254.169.254", new Set())!;
    expect(mcpOAuthRequestError(new EgressRedirectBlocked("https://169.254.169.254", metadata.reason, metadata.action), "https://169.254.169.254").message).toMatch(/cloud metadata address/);
    expect(mcpOAuthRequestError(new EgressRedirectBlocked("https://10.1.2.4", localNetworkDecision("10.1.2.4", new Set())!.reason, { kind: "allow-host", host: "10.1.2.4" }), "https://10.1.2.4").message).toMatch(/on your local network/);
  });

  it("a refusal of this machine or a reserved address never passes on the policy's text for the agent", () => {
    for (const url of ["http://127.0.0.1:9/token", "https://0.0.0.0/token"]) {
      const agentText = `Blocked: ${new URL(url).hostname} is a private/reserved IPv4 address. ${PRIVATE_ADDRESS_WAY_OUT}`;
      const said = mcpOAuthRequestError(new EgressRedirectBlocked(url, agentText), url).message;
      expect(said).not.toMatch(/process_start|process_status|Blocked:/);
      expect(said).toMatch(/^Web access (does not let this sign-in reach 127\.0\.0\.1 on this machine|never reaches 0\.0\.0\.0, a reserved address)/);
      expect(said).toMatch(/nothing was sent/);
    }
  });
});

describe("strict web access and a token endpoint at a literal address", () => {
  function strict(allow: string[]): void {
    writeFileSync(join(dir, "security.json"), JSON.stringify({ egressMode: "strict" }));
    writeFileSync(join(dir, "egress-allowlist.json"), JSON.stringify(allow));
  }

  it("a public IP address off the allowlist gets the same allow-this-host notice at renewal as a name, and is not sent to", async () => {
    const config: MCPRemoteServerConfig = { url: "https://mcp.example.com/mcp", origin: "operator" };
    saveMcpOAuth(vault, {
      serverUrl: config.url, issuer: "https://8.8.8.8", resource: config.url, tokenEndpoint: "https://8.8.8.8/token",
      clientId: "client-1", tokenAuth: "none", registered: true, expiresAt: Date.now() - 1000, issuedAt: Date.now() - 3_600_000,
    }, { access: "at-expired-0123456789AB", refresh: "rt-kept-0123456789abcdefAB" });
    expect(strictWebAccessRefusedHost("https://8.8.8.8/token")).toBeNull();
    strict(["mcp.example.com"]);
    expect(strictWebAccessRefusedHost("https://8.8.8.8/token")).toBe("8.8.8.8");
    const auth = new McpBearerAuth({ serverName: "docs", config, vault: () => vault });
    expect(await auth.bearer()).toBeNull();
    expect(auth.renewalNotice).toBe(strictWebAccessMessage("8.8.8.8", "and the sign-in is renewed within a minute"));
    expect(loadMcpOAuth(vault, config.url)?.refresh).toBe("rt-kept-0123456789abcdefAB");
    // A private address and this machine are not the allowlist's to name: the fetch judges them, in their own words.
    expect(strictWebAccessRefusedHost("https://10.1.2.3/token")).toBeNull();
    expect(strictWebAccessRefusedHost("http://127.0.0.1:9/token")).toBeNull();
  });

  it("a public IP address off the allowlist is named by the sign-in's own check, before the user is sent to approve", async () => {
    await expect(assertMcpOAuthEgress("https://8.8.8.8/token")).resolves.toBeUndefined();
    strict(["mcp.example.com"]);
    await expect(assertMcpOAuthEgress("https://8.8.8.8/token")).rejects.toThrow(
      "Web access allows only the sites you listed, and 8.8.8.8 is not one of them. Allow 8.8.8.8 in Settings → Security → Web access, then sign in again.",
    );
    await expect(assertMcpOAuthEgress("https://mcp.example.com/token")).resolves.toBeUndefined();
    strict(["mcp.example.com", "8.8.8.8"]);
    await expect(assertMcpOAuthEgress("https://8.8.8.8/token")).resolves.toBeUndefined();
  });
});

describe("a 401 to a server reached with a static key", () => {
  it("says to check its credentials, needs no sign-in, and the next call reaches the server again", async () => {
    const mcp = await FakeMcpHttpServer.start();
    closers.push(() => mcp.close());
    const config: MCPRemoteServerConfig = { url: mcp.url, transport: "streamable-http", origin: "operator", headers: { "X-Api-Key": "static-key-0123456789" } };
    const conn = connection(config);
    await conn.connect();
    let refusedOnce = false;
    mcp.intercept = (req, res) => {
      if (req.body?.method !== "tools/call" || refusedOnce) return false;
      refusedOnce = true;
      res.writeHead(401, { "www-authenticate": 'Bearer error="invalid_token"' }).end();
      return true;
    };
    const first = await conn.callTool("echo", { text: "a" });
    expect(first.content).toMatch(/HTTP 401\): check its credentials/);
    expect(conn.needsSignIn).toBe(false);
    expect(mcpServerStatus("docs", config, conn, dir, false)).toMatchObject({ authState: "none" });
    expect((await conn.callTool("echo", { text: "b" })).isError).toBe(false);
  });

  it("a Bearer challenge needs a sign-in only when one could answer it, and a held server is checked again after a minute", async () => {
    let now = Date.now();
    let mono = 0;
    setMcpRenewalClock(() => mono);
    const url = "https://mcp.example.com/mcp";
    const keyed = new McpBearerAuth({ serverName: "docs", config: { url, origin: "operator", headers: { "X-Api-Key": "k" } }, vault: () => vault, now: () => now });
    expect(await keyed.unauthorized(null, {})).toBe(false);
    expect(keyed.needsSignIn).toBe(false);
    expect(await keyed.unauthorized(null, { resourceMetadata: `${url}/.well-known` })).toBe(false);
    expect(keyed.needsSignIn).toBe(true);
    const oauth = new McpBearerAuth({ serverName: "docs", config: { url, origin: "operator", headers: { "X-Api-Key": "k" }, auth: { type: "oauth" } }, vault: () => vault, now: () => now });
    await oauth.unauthorized(null, null);
    expect(oauth.needsSignIn).toBe(true);
    const bare = new McpBearerAuth({ serverName: "docs", config: { url, origin: "operator" }, vault: () => vault, now: () => now });
    await bare.unauthorized(null, {});
    expect(bare.holdingRequests).toBe(true);
    // The minute is on the monotonic clock: the wall clock jumping ahead an hour does not end it...
    now += 3_600_000;
    expect(bare.holdingRequests).toBe(true);
    // ...nor one jumping back stretch it.
    now -= 7_200_000;
    mono += 61_000;
    expect(bare.holdingRequests).toBe(false);
    bare.answered(null);
    expect(bare.needsSignIn).toBe(false);
  });
});

describe("renewals over time", () => {
  it("a server that refuses every token costs one renewal per backoff, and three refused in a row need a sign-in that no answer lifts", async () => {
    const mcp = await protectedServer();
    const config: MCPRemoteServerConfig = { url: mcp.url, transport: "streamable-http", origin: "operator" };
    await signIn(config, await challengeOf(mcp.url, "POST"));
    const conn = connection(config);
    await conn.connect();
    mcp.acceptTokens!.clear();
    as.onAccessToken = () => {};
    for (let i = 0; i < 6; i++) expect((await conn.callTool("echo", { text: `${i}` })).content).toMatch(/could not be renewed just now/);
    expect(refreshGrants()).toBe(1);
    expect(conn.needsSignIn).toBe(false);

    let mono = 0;
    setMcpRenewalClock(() => mono);
    const auth = new McpBearerAuth({ serverName: "docs", config, vault: () => vault });
    for (let round = 1; round <= 3; round++) {
      const sent = loadMcpOAuth(vault, mcp.url)!.access!;
      expect(await auth.unauthorized(sent, null)).toBe(true);
      // The request's one retry, with the renewed token, refused at once.
      expect(await auth.unauthorized(loadMcpOAuth(vault, mcp.url)!.access!, null, false)).toBe(false);
      expect(auth.needsSignIn).toBe(round === 3);
      mono += 11 * 60_000;
    }
    const grants = refreshGrants();
    expect(await auth.unauthorized(loadMcpOAuth(vault, mcp.url)!.access!, null)).toBe(false);
    expect(refreshGrants()).toBe(grants);
    // It sticks: a 2xx answer does not lift it, nor does another connection to the address get a renewal.
    auth.answered(loadMcpOAuth(vault, mcp.url)!.access!);
    expect(auth.needsSignIn).toBe(true);
    const other = new McpBearerAuth({ serverName: "docs-test", config, vault: () => vault });
    expect(other.needsSignIn).toBe(true);
    mono += 60 * 60_000;
    expect(await other.unauthorized(loadMcpOAuth(vault, mcp.url)!.access!, null)).toBe(false);
    expect(refreshGrants()).toBe(grants);
    // A new sign-in or a sign-out (forgetMcpRenewals) lifts it.
    forgetMcpRenewals(mcp.url);
    auth.answered(null);
    expect(auth.needsSignIn).toBe(false);
  });

  it("a short-lived token is renewed within a quarter of its lifetime, not before every request", async () => {
    as.accessLifetimeS = 30;
    const mcp = await protectedServer();
    const config: MCPRemoteServerConfig = { url: mcp.url, origin: "operator" };
    const { signedIn } = await signIn(config, await challengeOf(mcp.url, "POST"));
    const start = Date.now();
    let now = start + 10_000;
    const auth = new McpBearerAuth({ serverName: "docs", config, vault: () => vault, now: () => now });
    expect(await auth.bearer()).toBe(signedIn.access);
    expect(refreshGrants()).toBe(0);
    now = start + 25_000;
    expect(await auth.bearer()).not.toBe(signedIn.access);
    expect(refreshGrants()).toBe(1);
  });

  it("a 401 for a token renewed less than 30 s ago, by the monotonic clock, is a renewed token refused at once even after the server took it", async () => {
    const mcp = await protectedServer();
    const config: MCPRemoteServerConfig = { url: mcp.url, origin: "operator" };
    const { signedIn } = await signIn(config, await challengeOf(mcp.url, "POST"));
    let now = Date.now();
    let mono = 0;
    setMcpRenewalClock(() => mono);
    const auth = new McpBearerAuth({ serverName: "docs", config, vault: () => vault, now: () => now });
    expect(await auth.unauthorized(signedIn.access!, null)).toBe(true);
    const first = loadMcpOAuth(vault, mcp.url)!.access!;
    auth.answered(first);
    // The wall clock jumps an hour ahead while 10 s pass: the token is still one renewed 10 s ago.
    now += 3_600_000;
    mono += 10_000;
    expect(await auth.unauthorized(first, null)).toBe(false);
    expect(auth.renewalPaused).toBe(true);
    expect(refreshGrants()).toBe(1);
    // Past the backoff, it is renewed; one refused more than 30 s after its renewal is renewed at once, with no backoff.
    now += 31_000;
    mono += 31_000;
    expect(await auth.unauthorized(first, null)).toBe(true);
    const second = loadMcpOAuth(vault, mcp.url)!.access!;
    auth.answered(second);
    now += 31_000;
    mono += 31_000;
    expect(await auth.unauthorized(second, null)).toBe(true);
    expect(refreshGrants()).toBe(3);
    expect(auth.renewalPaused).toBe(false);
  });

  it("at most six renewals a 401 asks for per address in ten minutes, across connections; then only a sign-in or sign-out helps", async () => {
    const mcp = await protectedServer();
    const config: MCPRemoteServerConfig = { url: mcp.url, origin: "operator" };
    await signIn(config, await challengeOf(mcp.url, "POST"));
    let mono = 0;
    setMcpRenewalClock(() => mono);
    const conns = [0, 1].map(i => new McpBearerAuth({ serverName: `docs-${i}`, config, vault: () => vault }));
    for (let i = 0; i < 6; i++) {
      const token = loadMcpOAuth(vault, mcp.url)!.access!;
      expect(await conns[i % 2].unauthorized(token, null)).toBe(true);
      conns[i % 2].answered(loadMcpOAuth(vault, mcp.url)!.access!);
      mono += 31_000;
    }
    expect(refreshGrants()).toBe(6);
    const last = conns[0];
    expect(await last.unauthorized(loadMcpOAuth(vault, mcp.url)!.access!, null)).toBe(false);
    expect(last.needsSignIn).toBe(true);
    expect(refreshGrants()).toBe(6);
    // It sticks: ten minutes later, with the server answering 2xx again, a 401 still asks for no renewal, on either connection.
    mono += 10 * 60_000;
    last.answered(loadMcpOAuth(vault, mcp.url)!.access!);
    expect(last.needsSignIn).toBe(true);
    expect(conns[1].needsSignIn).toBe(true);
    expect(await last.unauthorized(loadMcpOAuth(vault, mcp.url)!.access!, null)).toBe(false);
    expect(await conns[1].unauthorized(loadMcpOAuth(vault, mcp.url)!.access!, null)).toBe(false);
    expect(refreshGrants()).toBe(6);
    // A new sign-in or a sign-out (forgetMcpRenewals) starts the count over.
    forgetMcpRenewals(mcp.url);
    const fresh = new McpBearerAuth({ serverName: "docs", config, vault: () => vault });
    expect(await fresh.unauthorized(loadMcpOAuth(vault, mcp.url)!.access!, null)).toBe(true);
    expect(refreshGrants()).toBe(7);
  });

  it("at the cap, a server that answers its ping replies 2xx and 401 in turn writes one line and is sent no token request", async () => {
    const mcp = await protectedServer({ listen: true });
    const config: MCPRemoteServerConfig = { url: mcp.url, transport: "streamable-http", origin: "operator" };
    await signIn(config, await challengeOf(mcp.url, "POST"));
    let mono = 0;
    setMcpRenewalClock(() => mono);
    // Another connection to the address used the window's six renewals.
    const other = new McpBearerAuth({ serverName: "docs-test", config, vault: () => vault });
    for (let i = 0; i < 6; i++) {
      expect(await other.unauthorized(loadMcpOAuth(vault, mcp.url)!.access!, null)).toBe(true);
      other.answered(loadMcpOAuth(vault, mcp.url)!.access!);
      mono += 31_000;
    }
    const conn = connection(config);
    await conn.connect();
    await vi.waitFor(() => expect(mcp.listenerCount).toBe(1));
    const logged: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, level).mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(" ")); });
    let replies = 0;
    mcp.intercept = (req, res) => {
      if (req.method !== "POST" || req.body?.method) return false;
      // Every other reply to a ping is answered 401; the rest go through to a 2xx.
      if (replies++ % 2 === 0) return false;
      res.writeHead(401, { "www-authenticate": 'Bearer error="invalid_token"' }).end();
      return true;
    };
    // One at a time, so the client's cap on answers in flight refuses none.
    for (let i = 0; i < 40; i++) {
      mcp.push({ jsonrpc: "2.0", id: `ping-${i}`, method: "ping" });
      await vi.waitFor(() => expect(replies).toBe(i + 1));
    }
    expect(refreshGrants()).toBe(6);
    expect(logged.filter(l => /6 of its renewals within 10 minutes were asked for by a 401 or refused at once/.test(l))).toHaveLength(1);
    expect(logged.length).toBeLessThan(10);
    expect(conn.needsSignIn).toBe(true);
  });

  it("the backoff is measured on the monotonic clock: a wall-clock jump neither ends it early nor stretches it", async () => {
    const mcp = await protectedServer();
    const config: MCPRemoteServerConfig = { url: mcp.url, origin: "operator" };
    const { signedIn } = await signIn(config, await challengeOf(mcp.url, "POST"));
    as.answerToken = form => form.get("grant_type") === "refresh_token" ? { status: 503, body: {} } : null;
    let now = Date.now();
    let mono = 0;
    setMcpRenewalClock(() => mono);
    const auth = new McpBearerAuth({ serverName: "docs", config, vault: () => vault, now: () => now });
    expect(await auth.unauthorized(signedIn.access!, null)).toBe(false);
    expect(refreshGrants()).toBe(1);
    // The wall clock jumps an hour ahead with no time passing: still backing off.
    now += 3_600_000;
    expect(auth.renewalPaused).toBe(true);
    expect(await auth.unauthorized(signedIn.access!, null)).toBe(false);
    expect(refreshGrants()).toBe(1);
    // It jumps two hours back while the 30 s pass: the backoff is over.
    now -= 7_200_000;
    mono += 31_000;
    expect(auth.renewalPaused).toBe(false);
    as.answerToken = null;
    expect(await auth.unauthorized(signedIn.access!, null)).toBe(true);
    expect(refreshGrants()).toBe(2);
  });

  // Long-lived tokens are renewed when a 401 asks; ones that last 1 s (taken as 30 s) are renewed before they expire, which no 401 asks for.
  for (const [kind, lifetimeS] of [["long-lived", 3600], ["short-lived", 1]] as const) {
    it(`a server that takes each new ${kind} token once, then refuses it while flooding pings, gets a bounded number of renewals over an hour`, async () => {
      as.accessLifetimeS = lifetimeS;
      const { mcp, config, conn } = await pingedConnection();
      takeEachTokenOnce(mcp);
      const writes = vi.spyOn(vault, "set");
      const logged = captureLog();
      const grantsAt = await pingRounds(mcp, 120);
      // An hour of pings, each answer refused: a handful of renewals, never more than six in any ten minutes.
      expect(mcp.seen.filter(q => q.method === "POST" && !q.body?.method).length).toBeGreaterThan(200);
      // Each renewal is one refresh POST and three vault writes; past six, the server needs a sign-in and none is sent.
      expect(grantsAt.length).toBe(6);
      for (const t of grantsAt) expect(grantsAt.filter(u => u >= t && u - t < 10 * 60_000).length).toBeLessThanOrEqual(6);
      expect(writes.mock.calls.length).toBeLessThanOrEqual(3 * grantsAt.length);
      expect(conn.needsSignIn).toBe(true);
      expect(mcpServerStatus("docs", config, conn, dir, false)).toMatchObject({ authState: "needs-sign-in" });
      expect(logged.filter(l => /6 of its renewals within 10 minutes were asked for by a 401 or refused at once/.test(l))).toHaveLength(1);
      // One line per renewal refused, not one per refusal: six at most.
      expect(logged.filter(l => /Its sign-in could not be renewed/.test(l)).length).toBeLessThanOrEqual(6);
    });
  }

  it("short-lived tokens the server keeps taking are renewed before they expire for as long as it runs, with no sign-in needed", async () => {
    as.accessLifetimeS = 1;
    const { mcp, config, conn } = await pingedConnection();
    const logged = captureLog();
    const grantsAt = await pingRounds(mcp, 40);
    // Twenty fake minutes at one renewal per 30 s token: well past six in ten minutes, and none of them counts.
    expect(grantsAt.length).toBeGreaterThanOrEqual(30);
    expect(conn.needsSignIn).toBe(false);
    expect(mcpServerStatus("docs", config, conn, dir, false)).toMatchObject({ authState: "signed-in" });
    expect(logged.filter(l => /renewals within|Its sign-in could not be renewed/.test(l))).toEqual([]);
  });

  it("a token renewed before expiry and first refused more than ten minutes later counts from the refusal, not the renewal", async () => {
    const mcp = await protectedServer();
    const config: MCPRemoteServerConfig = { url: mcp.url, origin: "operator" };
    await signIn(config, await challengeOf(mcp.url, "POST"));
    // The hour-long token has 30 s left: the next request renews it first, with no 401 asking.
    const now = Date.now() + 3_570_000;
    let mono = 0;
    setMcpRenewalClock(() => mono);
    const auth = new McpBearerAuth({ serverName: "docs", config, vault: () => vault, now: () => now });
    const renewed = await auth.bearer();
    expect(refreshGrants()).toBe(1);
    // The server never takes it, and first refuses it eleven minutes on: that refusal counts.
    mono += 11 * 60_000;
    expect(await auth.unauthorized(renewed, null)).toBe(false);
    // So five renewals a 401 asks for fill the ten-minute window, and the sixth is not sent.
    for (let i = 0; i < 5; i++) {
      mono += 31_000;
      expect(await auth.unauthorized(loadMcpOAuth(vault, mcp.url)!.access!, null)).toBe(true);
      auth.answered(loadMcpOAuth(vault, mcp.url)!.access!);
    }
    expect(refreshGrants()).toBe(6);
    mono += 31_000;
    expect(await auth.unauthorized(loadMcpOAuth(vault, mcp.url)!.access!, null)).toBe(false);
    expect(auth.needsSignIn).toBe(true);
    expect(refreshGrants()).toBe(6);
  });

  it("a sign-in or sign-out starts over the counts of every live connection to the address, not only the one it reconnects", async () => {
    const mcp = await protectedServer();
    const config: MCPRemoteServerConfig = { url: mcp.url, origin: "operator" };
    await signIn(config, await challengeOf(mcp.url, "POST"));
    // The server refuses every token, the renewed ones included.
    mcp.acceptTokens!.clear();
    as.onAccessToken = () => {};
    let mono = 0;
    setMcpRenewalClock(() => mono);
    /** One request's 401 and its retry's, with the renewed token refused at once; true when the address then needs a sign-in. */
    const refusedRound = async (auth: McpBearerAuth): Promise<boolean> => {
      expect(await auth.unauthorized(loadMcpOAuth(vault, mcp.url)!.access!, null)).toBe(true);
      expect(await auth.unauthorized(loadMcpOAuth(vault, mcp.url)!.access!, null, false)).toBe(false);
      return auth.needsSignIn;
    };
    // The entry the user signs in through has two refused renewals in a row...
    const first = new McpBearerAuth({ serverName: "docs", config, vault: () => vault });
    for (let round = 1; round <= 2; round++) {
      expect(await refusedRound(first)).toBe(false);
      mono += 11 * 60_000;
    }
    // ...and so has a second Settings entry with the same address, the last one still backing off.
    const second = new McpBearerAuth({ serverName: "docs-copy", config, vault: () => vault });
    expect(await refusedRound(second)).toBe(false);
    mono += 11 * 60_000;
    expect(await refusedRound(second)).toBe(false);
    // The first entry's third makes the address need a sign-in that sticks, while the second still backs off.
    mono += 1000;
    expect(await refusedRound(first)).toBe(true);
    expect(second.renewalPaused).toBe(true);
    expect(await second.unauthorized(loadMcpOAuth(vault, mcp.url)!.access!, null)).toBe(false);
    expect(second.needsSignIn).toBe(true);
    expect(second.holdingRequests).toBe(true);

    // The sign-in reconnects `first` only; `second` keeps its instance, and starts over all the same.
    forgetMcpRenewals(mcp.url);
    expect(second.needsSignIn).toBe(false);
    expect(second.holdingRequests).toBe(false);
    expect(second.renewalPaused).toBe(false);
    // Its refused count starts over too: three more in a row, not one, before it needs a sign-in again.
    for (let round = 1; round <= 3; round++) {
      mono += 11 * 60_000;
      expect(await refusedRound(second)).toBe(round === 3);
    }
  });

  it("a request that went out with no token, the kept one expired and not renewable, is not sent again with none", async () => {
    const mcp = await protectedServer();
    const config: MCPRemoteServerConfig = { url: mcp.url, transport: "streamable-http", origin: "operator" };
    const { record, signedIn } = await signIn(config, await challengeOf(mcp.url, "POST"));
    const conn = connection(config);
    await conn.connect();
    const expire = () => saveMcpOAuth(vault, { ...record, expiresAt: Date.now() - 1000 }, { access: signedIn.access, refresh: signedIn.refresh });
    // Backing off: the token expired, and the token endpoint does not answer.
    expire();
    as.answerToken = form => form.get("grant_type") === "refresh_token" ? { status: 503, body: {} } : null;
    const calls = () => mcp.seen.filter(q => q.body?.method === "tools/call").length;
    const before = calls();
    expect((await conn.callTool("echo", { text: "x" })).content).toMatch(/could not be renewed just now/);
    expect(calls() - before).toBe(1);
    expect(refreshGrants()).toBe(1);

    // Stuck: the address used its six renewals, then the token expired.
    as.answerToken = null;
    forgetMcpRenewals(mcp.url);
    let mono = 0;
    setMcpRenewalClock(() => mono);
    const auth = new McpBearerAuth({ serverName: "docs", config, vault: () => vault });
    for (let i = 0; i < 6; i++) {
      expect(await auth.unauthorized(loadMcpOAuth(vault, mcp.url)!.access!, null)).toBe(true);
      auth.answered(loadMcpOAuth(vault, mcp.url)!.access!);
      mono += 31_000;
    }
    expect(await auth.unauthorized(loadMcpOAuth(vault, mcp.url)!.access!, null)).toBe(false);
    expect(auth.needsSignIn).toBe(true);
    const kept = loadMcpOAuth(vault, mcp.url)!;
    saveMcpOAuth(vault, { ...kept.record, expiresAt: Date.now() - 1000 }, { access: kept.access, refresh: kept.refresh });
    expect(await auth.bearer()).toBeNull();
    expect(await auth.unauthorized(null, null)).toBe(false);
    expect(auth.needsSignIn).toBe(true);
  });
});

/**
 * A signed-in connection to a server that pings it, with Date and performance
 * faked from before the connection is made, so its sign-in reads the same
 * clocks as the test (pingRounds advances them, then restores them, as
 * afterEach does after a failure).
 */
async function pingedConnection() {
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  const mcp = await protectedServer({ listen: true });
  const config: MCPRemoteServerConfig = { url: mcp.url, transport: "streamable-http", origin: "operator" };
  await signIn(config, await challengeOf(mcp.url, "POST"));
  const conn = connection(config);
  await conn.connect();
  await vi.waitFor(() => expect(mcp.listenerCount).toBe(1));
  return { mcp, config, conn };
}

/** The server takes each token it accepts on one request more after the first, then refuses it. */
function takeEachTokenOnce(mcp: FakeMcpHttpServer): void {
  const used = new Set<string>();
  mcp.intercept = req => {
    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (req.method === "POST" && mcp.acceptTokens!.has(token)) {
      if (used.has(token)) mcp.acceptTokens!.delete(token); else used.add(token);
    }
    return false;
  };
}

/** Every line written to the console from now on. */
function captureLog(): string[] {
  const logged: string[] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, level).mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(" ")); });
  return logged;
}

/** Real time with no new request to the server and no new refresh grant that
 *  counts as a round of pings having settled. */
const ROUND_QUIET_MS = 60;

/**
 * Waits until the client has done all it will with a round of pings: nothing
 * new reached the server or the authorization server for ROUND_QUIET_MS. A
 * fixed sleep let a slow machine (a loaded CI runner) carry a round's renewal
 * past the next 30 fake seconds, which moves the 10-minute window it is
 * counted in and lets a seventh renewal through.
 */
async function roundSettled(mcp: FakeMcpHttpServer): Promise<void> {
  // Polls counted rather than clocks read: Date and performance are faked here.
  const poll = 10;
  let last = "";
  let quietPolls = 0;
  while (quietPolls * poll < ROUND_QUIET_MS) {
    await realSleep(poll);
    const now = `${mcp.seen.length}/${refreshGrants()}`;
    quietPolls = now === last ? quietPolls + 1 : 0;
    last = now;
  }
}

/** `steps` rounds of twenty pings from the server, 30 fake seconds apart: when each refresh grant came, from the start. */
async function pingRounds(mcp: FakeMcpHttpServer, steps: number): Promise<number[]> {
  const grantsAt: number[] = [];
  try {
    const start = Date.now();
    for (let step = 0; step < steps; step++) {
      for (let i = 0; i < 20; i++) mcp.push({ jsonrpc: "2.0", id: `ping-${step}-${i}`, method: "ping" });
      await roundSettled(mcp);
      while (refreshGrants() > grantsAt.length) grantsAt.push(Date.now() - start);
      vi.advanceTimersByTime(30_000);
    }
  } finally {
    vi.useRealTimers();
  }
  return grantsAt;
}

describe("one renewal per server address", () => {
  it("two connections that see the same 401 share one renewal of a rotating refresh token, and both keep the sign-in", async () => {
    as.rotateRefresh = true;
    const mcp = await protectedServer();
    const config: MCPRemoteServerConfig = { url: mcp.url, origin: "operator" };
    const { signedIn } = await signIn(config, await challengeOf(mcp.url, "POST"));
    const a = new McpBearerAuth({ serverName: "docs", config, vault: () => vault });
    const b = new McpBearerAuth({ serverName: "docs-test", config, vault: () => vault });
    expect(await Promise.all([a.unauthorized(signedIn.access!, null), b.unauthorized(signedIn.access!, null)])).toEqual([true, true]);
    expect(refreshGrants()).toBe(1);
    expect(loadMcpOAuth(vault, mcp.url)).toMatchObject({ access: expect.stringMatching(/^at-/), refresh: expect.stringMatching(/^rt-/) });
    expect(loadMcpOAuth(vault, mcp.url)!.refresh).not.toBe(signedIn.refresh);
  });

  it("a refused renewal that another renewal overtook keeps the newer sign-in", async () => {
    const mcp = await protectedServer();
    const config: MCPRemoteServerConfig = { url: mcp.url, origin: "operator" };
    const { signedIn, record } = await signIn(config, await challengeOf(mcp.url, "POST"));
    as.answerToken = form => {
      if (form.get("grant_type") !== "refresh_token") return null;
      // Another process renewed first and saved its rotated refresh token.
      saveMcpOAuth(vault, record, { access: "at-other", refresh: "rt-other" });
      return { status: 400, body: { error: "invalid_grant" } };
    };
    const auth = new McpBearerAuth({ serverName: "docs", config, vault: () => vault });
    expect(await auth.unauthorized(signedIn.access!, null)).toBe(true);
    expect(loadMcpOAuth(vault, mcp.url)).toMatchObject({ access: "at-other", refresh: "rt-other" });
    expect(auth.needsSignIn).toBe(false);
  });
});

describe("what the token endpoint says", () => {
  const SECRET = "configuredSecret_ABCdef0123456789";

  /** A server set up with a client the user configured, its secret in the vault. */
  async function configured() {
    const mcp = await protectedServer();
    as.clients.set("configured-client", { redirectUris: [REDIRECT], secret: SECRET });
    vault.set("DOCS_CLIENT_SECRET", SECRET);
    const config: MCPRemoteServerConfig = {
      url: mcp.url, transport: "streamable-http", origin: "operator", auth: { type: "oauth", clientId: "configured-client", clientSecretRef: "DOCS_CLIENT_SECRET" },
    };
    const challenge = await challengeOf(mcp.url, "POST");
    return { mcp, config, challenge, client: (d: Parameters<typeof configuredMcpOAuthClient>[0]) => configuredMcpOAuthClient(d, "configured-client", SECRET) };
  }

  it("is quoted only as a registered error code, so a secret it echoes never reaches a log, a row, an error or a result", async () => {
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    }
    const { mcp, config, challenge, client } = await configured();
    // The code exchange answered with the secret, the verifier and the code it was sent.
    as.answerToken = form => ({ status: 400, body: { error: form.get("client_secret"), error_description: `${form.get("code_verifier")} ${form.get("code")}` } });
    const exchange = await signIn(config, challenge, client).then(() => null, (e: Error) => e);
    expect(exchange?.message).toBe("The authorization server refused the sign-in (HTTP 400)");
    as.answerToken = () => ({ status: 400, body: { error: "invalid_grant" } });
    expect((await signIn(config, challenge, client).then(() => null, (e: Error) => e))?.message).toMatch(/\(invalid_grant\)$/);

    as.answerToken = null;
    const { signedIn } = await signIn(config, challenge, client);
    const conn = connection(config);
    await conn.connect();
    mcp.acceptTokens!.clear();
    as.answerToken = form => form.get("grant_type") === "refresh_token" ? { status: 400, body: { error: form.get("client_secret"), error_description: form.get("refresh_token") } } : null;
    const refused = await conn.callTool("echo", { text: "x" });
    const row = mcpServerStatus("docs", config, conn, dir, false);
    const sinks = JSON.stringify({ lines, exchange: exchange?.message, refused, row });
    for (const secret of [SECRET, signedIn.access!, signedIn.refresh!]) expect(sinks).not.toContain(secret);
    // Not a code that says the grant is gone: the sign-in is kept, and renewal waits.
    expect(loadMcpOAuth(vault, mcp.url)).toMatchObject({ access: signedIn.access, refresh: signedIn.refresh });
    expect(lines.join("\n")).toMatch(/could not be renewed \(the token endpoint answered HTTP 400\)/);
  });

  it("a refusal that does not say the grant is gone (a firewall's 403) keeps the tokens; invalid_client drops them", async () => {
    const { mcp, config, challenge, client } = await configured();
    const { signedIn } = await signIn(config, challenge, client);
    as.answerToken = form => form.get("grant_type") === "refresh_token" ? { status: 403, body: "<html>blocked</html>" } : null;
    const auth = new McpBearerAuth({ serverName: "docs", config, vault: () => vault });
    expect(await auth.unauthorized(signedIn.access!, null)).toBe(false);
    expect(auth.renewalPaused).toBe(true);
    expect(loadMcpOAuth(vault, mcp.url)).toMatchObject({ refresh: signedIn.refresh });

    as.answerToken = form => form.get("grant_type") === "refresh_token" ? { status: 401, body: { error: "invalid_client" } } : null;
    const fresh = new McpBearerAuth({ serverName: "docs", config, vault: () => vault });
    expect(await fresh.unauthorized(signedIn.access!, null)).toBe(false);
    expect(fresh.needsSignIn).toBe(true);
    expect(loadMcpOAuth(vault, mcp.url)).toMatchObject({ access: undefined, refresh: undefined });
  });

  it("a token that is not a Bearer token is refused", async () => {
    const { config, challenge, client } = await configured();
    as.tokenType = "mac";
    await expect(signIn(config, challenge, client)).rejects.toThrow(/not a Bearer token/);
  });
});

describe("the vault names a sign-in is kept under", () => {
  it("are the app's own, never listed to the agent", () => {
    expect(isAppHeldSecretName(`${mcpOAuthPrefix("https://mcp.example.com/mcp")}ABCDEF01_ACCESS`)).toBe(true);
    expect(isAppHeldSecretName("GITHUB_TOKEN")).toBe(false);
  });
});
