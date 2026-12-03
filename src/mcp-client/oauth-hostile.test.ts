// What a hostile or broken authorization server (or a planted vault entry)
// cannot make a remote MCP server's sign-in do, against the same in-process
// protected resource and authorization server as oauth.test.ts:
// - a token or client secret that cannot be one (a letter, a space, ordinary
//   text such as a path or a host name) is never kept, so it can neither mask
//   ordinary text nor be cut from what the send-time judge reads; only the
//   exact token is masked; and the bearer is never an approved value there;
// - an answer that is JSON but not an object (null, a number, an array) fails
//   the exchange, the refresh and the registration cleanly, and a renewal that
//   throws backs off like one with no answer; a registered client id is
//   printable ASCII of at most 512 characters;
// - a record under a name its issuer does not hash to is not read, and a kept
//   token endpoint is judged again before a renewal sends anything to it; an
//   MCP entry's `${secret:NAME}` never resolves a sign-in's vault entry;
// - a sign-out while a renewal is out stays signed out;
// - tokens that are dead on arrival cost one renewal per backoff;
// - a success answer that cannot be read says so; an entry set to no
//   sign-in keeps its 401; one-word and .localhost hosts are refused; an
//   issuer's trailing slash is the same issuer.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { generatePkce } from "../auth/pkce.js";
import { registerRedactedSecretValue, unregisterRedactedSecretValue } from "../security/secrets/index.js";
import { MCPConnection } from "./connection.js";
import { FakeMcpHttpServer } from "./fake-mcp-http-server.test-helper.js";
import { FakeOAuthServer } from "./fake-oauth-server.test-helper.js";
import { McpBearerAuth } from "./oauth-bearer.js";
import { exchangeMcpAuthorizationCode, mcpAuthorizationUrl, registerMcpOAuthClient } from "./oauth-client.js";
import { discoverMcpAuthorization, mcpOAuthEndpointProblem, mcpOAuthReach, parseBearerChallenge } from "./oauth-discovery.js";
import {
  bindMcpOAuthIssuer, configuredMcpClientSecret, dropMcpOAuth, loadMcpOAuth, mcpOAuthPrefix, type McpOAuthVault, saveMcpOAuth, setMcpOAuthVault,
} from "./oauth-tokens.js";
import { expandPlaceholdersDeep, resolveRemoteHeadersForSend, setSecretDestinationCheck, setSecretLookup } from "./placeholders.js";
import type { MCPRemoteServerConfig } from "./types.js";

class MemoryVault implements McpOAuthVault {
  readonly values = new Map<string, string>();
  get(name: string): string | undefined { return this.values.get(name); }
  set(name: string, value: string): void { this.values.set(name, value); }
  delete(name: string): boolean { return this.values.delete(name); }
  namesWithPrefix(prefix: string): string[] { return [...this.values.keys()].filter(n => n.startsWith(prefix)); }
}

const REDIRECT = "http://127.0.0.1:53682/callback";
/** A stored secret's value, with a "Q" in it. */
const STORED = "sk_live_51HxQ2pZ9vR7tY3mK8nL4wJ6";
let dir: string;
let vault: MemoryVault;
let mcp: FakeMcpHttpServer;
let as: FakeOAuthServer;
const closers: Array<() => Promise<void> | void> = [];
const prevDataDir = process.env.LAX_DATA_DIR;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "lax-mcp-oauth-hostile-"));
  process.env.LAX_DATA_DIR = dir;
  vault = new MemoryVault();
  setMcpOAuthVault(vault);
  mcp = await FakeMcpHttpServer.start();
  as = await FakeOAuthServer.start();
  closers.push(() => mcp.close(), () => as.close());
  mcp.acceptTokens = new Set();
  mcp.protectedResource = { resource: mcp.url, authorization_servers: [as.issuer] };
  as.onAccessToken = token => { mcp.acceptTokens!.add(token); };
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closers.splice(0).reverse()) await close();
  setMcpOAuthVault(null);
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dir, { recursive: true, force: true });
});

const remote = (extra: Partial<MCPRemoteServerConfig> = {}): MCPRemoteServerConfig =>
  ({ url: mcp.url, transport: "streamable-http", origin: "operator", ...extra });

async function signIn(config: MCPRemoteServerConfig = remote()) {
  const r = await fetch(config.url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  await r.arrayBuffer();
  const reach = mcpOAuthReach(config);
  const discovery = await discoverMcpAuthorization(reach, parseBearerChallenge(r.headers.get("www-authenticate")));
  const client = await registerMcpOAuthClient(discovery, REDIRECT, reach);
  const pkce = generatePkce();
  const code = as.approve(mcpAuthorizationUrl({ discovery, client, redirectUri: REDIRECT, state: "s", codeChallenge: pkce.challenge }));
  const record = await exchangeMcpAuthorizationCode({ reach, discovery, client, code, redirectUri: REDIRECT, verifier: pkce.verifier, vault });
  return { record, discovery, signedIn: loadMcpOAuth(vault, config.url)! };
}

const refreshGrants = (): number => as.grants().filter(g => g === "refresh_token").length;
const tokenAnswer = (access: string, extra: Record<string, unknown> = {}) => ({ status: 200, body: { access_token: access, token_type: "Bearer", expires_in: 3600, ...extra } });

describe("an issued value that cannot be a credential", () => {
  it("is refused at the code exchange, and nothing is kept", async () => {
    for (const bad of [tokenAnswer("Q"), tokenAnswer("a token with spaces in it"), tokenAnswer("at-long-enough-0123456789", { refresh_token: "e" })]) {
      as.answerToken = form => form.get("grant_type") === "authorization_code" ? bad : null;
      await expect(signIn()).rejects.toThrow(/issued a token that is not one \(not 16 to 4096 printable characters/);
      expect(vault.namesWithPrefix(mcpOAuthPrefix(mcp.url))).toEqual([]);
    }
  });

  it("is refused at a renewal, which ends the sign-in", async () => {
    const { signedIn } = await signIn();
    as.answerToken = form => form.get("grant_type") === "refresh_token" ? tokenAnswer("e") : null;
    const auth = new McpBearerAuth({ serverName: "docs", config: remote(), vault: () => vault });
    expect(await auth.unauthorized(signedIn.access!, null)).toBe(false);
    expect(auth.needsSignIn).toBe(true);
    expect(loadMcpOAuth(vault, mcp.url)).toMatchObject({ access: undefined, refresh: undefined });
  });

  it("is refused as a registered client secret", async () => {
    as.issueClientSecret = "x";
    await expect(signIn()).rejects.toThrow(/issued a client secret that is not one/);
  });

  it("a success status whose answer cannot be read says so, not that it was refused", async () => {
    as.answerToken = form => form.get("grant_type") === "authorization_code" ? { status: 200, body: { nothing: true } } : null;
    await expect(signIn()).rejects.toThrow("The authorization server's answer to the sign-in could not be read");
  });
});

describe("the send-time judge", () => {
  beforeEach(() => registerRedactedSecretValue(STORED, "vault:OTHER_KEY"));
  afterEach(() => unregisterRedactedSecretValue(STORED, "vault:OTHER_KEY"));

  it("still refuses another stored secret's value when the sign-in's token is one letter it contains", async () => {
    const { record } = await signIn();
    // A token kept before shapes were checked (or planted): it must not switch the judge off.
    saveMcpOAuth(vault, record, { access: "Q" });
    mcp.acceptTokens!.add("Q");
    const conn = new MCPConnection("docs", remote(), [], false, remote(), dir);
    closers.push(() => conn.disconnect());
    await conn.connect();
    const r = await conn.callTool("echo", { text: `key ${STORED}` });
    expect(r.isError).toBe(true);
    expect(String(r.content)).toMatch(/Blocked at send: .* carries a stored secret's value/);
    expect(JSON.stringify(mcp.seen)).not.toContain(STORED);
  });
});

describe("a planted or stale vault entry", () => {
  it("a record under a name its issuer does not hash to is not read", () => {
    const record = { serverUrl: mcp.url, issuer: as.issuer, resource: mcp.url, tokenEndpoint: `${as.origin}/token`, clientId: "c", tokenAuth: "none", registered: false, expiresAt: null };
    vault.set(`${mcpOAuthPrefix(mcp.url)}DEADBEEF_RECORD`, JSON.stringify(record));
    vault.set(`${mcpOAuthPrefix(mcp.url)}DEADBEEF_REFRESH`, "rt-planted-0123456789abcdef");
    expect(loadMcpOAuth(vault, mcp.url)).toBeNull();
    expect(new McpBearerAuth({ serverName: "docs", config: remote(), vault: () => vault }).secretValues()).toEqual([]);
  });

  it("an entry whose client secret reference names a sign-in's entry (hand-edited past the save check) never reads or sends it", async () => {
    const { signedIn } = await signIn();
    const held = `${mcpOAuthPrefix(mcp.url)}DEADBEEF_REFRESH`;
    vault.set(held, "rt-someone-elses-0123456789");
    expect(configuredMcpClientSecret(vault, held)).toBeUndefined();
    expect(configuredMcpClientSecret(vault, "DOCS_CLIENT_SECRET")).toBeUndefined();
    vault.set("DOCS_CLIENT_SECRET", "cs-Configured-0123456789");
    expect(configuredMcpClientSecret(vault, "DOCS_CLIENT_SECRET")).toBe("cs-Configured-0123456789");
    const auth = new McpBearerAuth({ serverName: "docs", config: remote({ auth: { type: "oauth", clientSecretRef: held } }), vault: () => vault });
    expect(auth.secretValues()).not.toContain("rt-someone-elses-0123456789");
    await auth.unauthorized(signedIn.access!, null);
    expect(JSON.stringify(as.seen)).not.toContain("rt-someone-elses-0123456789");
  });

  it("a kept token endpoint this server may not use ends the sign-in before anything is sent to it", async () => {
    const { record, signedIn } = await signIn();
    saveMcpOAuth(vault, { ...record, tokenEndpoint: "http://tokens.example.com/token" }, { access: signedIn.access, refresh: signedIn.refresh });
    const auth = new McpBearerAuth({ serverName: "docs", config: remote(), vault: () => vault });
    expect(await auth.unauthorized(signedIn.access!, null)).toBe(false);
    expect(auth.needsSignIn).toBe(true);
    expect(refreshGrants()).toBe(0);
    expect(loadMcpOAuth(vault, mcp.url)).toMatchObject({ access: undefined, refresh: undefined });
  });
});

describe("an MCP entry that names a sign-in's vault entry", () => {
  const held = `${mcpOAuthPrefix("https://other.example.com/mcp")}DEADBEEF_ACCESS`;
  beforeEach(() => {
    setSecretLookup(name => (name === held ? "at-someone-elses-0123456789" : undefined));
    setSecretDestinationCheck(() => true);
  });
  afterEach(() => { setSecretLookup(null); setSecretDestinationCheck(null); });

  it("never sends it in a remote server's header, even where an approval would let it go", () => {
    expect(() => resolveRemoteHeadersForSend({ Authorization: `Bearer \${secret:${held}}` }, mcp.url)).toThrow(/keeps for its own sign-ins/);
  });

  it("never expands it into a local server's environment: it reads as missing", () => {
    const { config, missing } = expandPlaceholdersDeep({ command: "node", args: [], env: { TOKEN: `\${secret:${held}}` } });
    expect(missing).toEqual([held]);
    expect(config.env?.TOKEN).toBe(`\${secret:${held}}`);
  });
});

describe("a sign-out while a renewal is out", () => {
  it("stays signed out: the renewal's tokens are not kept", async () => {
    const { signedIn } = await signIn();
    as.answerToken = form => {
      if (form.get("grant_type") === "refresh_token") dropMcpOAuth(vault, mcp.url);
      return null;
    };
    const auth = new McpBearerAuth({ serverName: "docs", config: remote(), vault: () => vault });
    expect(await auth.unauthorized(signedIn.access!, null)).toBe(false);
    expect(refreshGrants()).toBe(1);
    expect(vault.namesWithPrefix(mcpOAuthPrefix(mcp.url))).toEqual([]);
    expect(await auth.bearer()).toBeNull();
  });
});

describe("tokens dead on arrival", () => {
  it("are taken to last 30 s, so requests are not each renewed; one the server refuses costs one renewal per backoff", async () => {
    as.accessLifetimeS = 0.001;
    const { record } = await signIn();
    expect(record.expiresAt! - record.issuedAt!).toBe(30_000);
    const conn = new MCPConnection("docs", remote(), [], false, remote(), dir);
    closers.push(() => conn.disconnect());
    await conn.connect();
    for (let i = 0; i < 5; i++) expect((await conn.callTool("echo", { text: `${i}` })).isError).toBe(false);
    expect(refreshGrants()).toBe(0);

    // Really dead: the server refuses every token. One renewal, then the backoff holds.
    mcp.acceptTokens!.clear();
    as.onAccessToken = () => {};
    for (let i = 0; i < 5; i++) expect((await conn.callTool("echo", { text: `${i}` })).content).toMatch(/could not be renewed just now/);
    expect(refreshGrants()).toBe(1);
  });
});

describe("small edges", () => {
  it("an entry set to no sign-in keeps its 401, even with a resource_metadata challenge", async () => {
    const auth = new McpBearerAuth({ serverName: "docs", config: remote({ auth: { type: "none" } }), vault: () => vault });
    expect(await auth.unauthorized(null, { resourceMetadata: `${mcp.url}/.well-known` })).toBe(false);
    expect(auth.needsSignIn).toBe(false);
  });

  it("a one-word or .localhost endpoint is refused for a server elsewhere; a one-word one is tried for a server the user added on that network", () => {
    const publicServer = mcpOAuthReach({ url: "https://mcp.example.com/mcp", origin: "operator" });
    expect(mcpOAuthEndpointProblem("https://intranet/authorize", publicServer)).toMatch(/private network/);
    expect(mcpOAuthEndpointProblem("https://nas./x", publicServer)).toMatch(/private network/);
    expect(mcpOAuthEndpointProblem("https://foo.localhost/x", publicServer)).toMatch(/only this machine answers/);
    expect(mcpOAuthEndpointProblem("https://intranet/auth", mcpOAuthReach({ url: "https://intranet/mcp", origin: "operator" }))).toBeNull();
    expect(mcpOAuthEndpointProblem("https://intranet/auth", mcpOAuthReach({ url: "https://intranet/mcp", origin: "agent" }))).toMatch(/private network/);
  });

  it("an issuer with or without its root slash is the same issuer: the refresh token stays", async () => {
    const { signedIn } = await signIn();
    expect(bindMcpOAuthIssuer(vault, mcp.url, `${as.issuer}/`)).toBe(false);
    expect(loadMcpOAuth(vault, mcp.url)?.refresh).toBe(signedIn.refresh);
  });
});

describe("an issued value with colons", () => {
  // Cloudflare's OAuth provider (mcp.cloudflare.com and other servers built on it)
  // issues `user:grant:secret`: not RFC 6750's b64token, but a credential, and safe in a header.
  it("is kept as the access and refresh token", async () => {
    const access = "9f3a1c:Gr4ntAbc:Zx8KqP0vR2mT5wY7";
    const refresh = "9f3a1c:Gr4ntAbc:Rf2LmN8sQ4tU6vW1";
    as.answerToken = form => form.get("grant_type") === "authorization_code" ? tokenAnswer(access, { refresh_token: refresh }) : null;
    const { signedIn } = await signIn();
    expect(signedIn.access).toBe(access);
    expect(signedIn.refresh).toBe(refresh);
  });
});

describe("an issued value that is ordinary text", () => {
  // No space and long enough, but text an agent reads every day: kept, it would be masked out of its server's replies.
  const TEXT = ["node_modules/.bin/tsc", "api.github.com/repos", "import React from 'react'", "SHOUTING_CONSTANT_NAME", "x".repeat(4097)];

  it.each(TEXT.map((t) => [t.length > 40 ? `${t.length} characters` : t, t]))("%s is refused as an access token, a refresh token and a client secret", async (_label, text) => {
    as.answerToken = form => form.get("grant_type") === "authorization_code" ? tokenAnswer(text) : null;
    await expect(signIn()).rejects.toThrow(/issued a token that is not one/);
    as.answerToken = form => form.get("grant_type") === "authorization_code" ? tokenAnswer("at-Long-enough-0123456789", { refresh_token: text }) : null;
    await expect(signIn()).rejects.toThrow(/issued a token that is not one/);
    as.answerToken = null;
    as.issueClientSecret = text;
    await expect(signIn()).rejects.toThrow(/issued a client secret that is not one/);
    expect(vault.namesWithPrefix(mcpOAuthPrefix(mcp.url))).toEqual([]);
  });

  it.each([
    "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlLTAxMjM0NTY3ODk",
    "gho_16C7e42F292c6912E7710c838347Ae178B4a",
    "ya29.a0AfB_byC1x2y3z4w5v6u7",
    "9f86d081884c7d659a2feaa0c55ad015",
    "Zm9vYmFyYmF6cXV4/+0123456789==",
  ])("a real token's shape is kept: %s", async (token) => {
    as.answerToken = form => form.get("grant_type") === "authorization_code" ? tokenAnswer(token, { refresh_token: `${token}-r` }) : null;
    const { signedIn } = await signIn();
    expect(signedIn).toMatchObject({ access: token, refresh: `${token}-r` });
  });

  it("only the exact token is masked in what its server sends back, never a word of it", async () => {
    const token = "at-Exact0123-prefix-word-4567";
    as.answerToken = form => form.get("grant_type") === "authorization_code" ? tokenAnswer(token) : null;
    await signIn();
    mcp.acceptTokens!.add(token);
    const conn = new MCPConnection("docs", remote(), [], false, remote(), dir);
    closers.push(() => conn.disconnect());
    await conn.connect();
    const r = await conn.callTool("echo", { text: `whole ${token}; words prefix word Exact0123 4567` });
    expect(String(r.content)).not.toContain(token);
    expect(String(r.content)).toContain("whole ••••");
    expect(String(r.content)).toContain("words prefix word Exact0123 4567");
  });
});

describe("an answer that is JSON but not an object", () => {
  const NOT_OBJECTS: unknown[] = [null, 42, [1, 2], "text", true];

  it.each(NOT_OBJECTS)("%j to the code exchange fails cleanly, by its status", async (body) => {
    as.answerToken = form => form.get("grant_type") === "authorization_code" ? { status: 200, body } : null;
    await expect(signIn()).rejects.toThrow("The authorization server's answer to the sign-in could not be read");
    as.answerToken = form => form.get("grant_type") === "authorization_code" ? { status: 400, body } : null;
    await expect(signIn()).rejects.toThrow("The authorization server refused the sign-in (HTTP 400)");
  });

  it.each(NOT_OBJECTS)("%j to a refresh backs off: one request, however many calls follow", async (body) => {
    const { signedIn } = await signIn();
    as.answerToken = form => form.get("grant_type") === "refresh_token" ? { status: 200, body } : null;
    const auth = new McpBearerAuth({ serverName: "docs", config: remote(), vault: () => vault });
    for (let i = 0; i < 5; i++) expect(await auth.unauthorized(signedIn.access!, null)).toBe(false);
    expect(refreshGrants()).toBe(1);
    expect(auth.renewalPaused).toBe(true);
    expect(auth.needsSignIn).toBe(false);
  });

  it.each(NOT_OBJECTS)("%j to registration fails cleanly, naming the authorization server's answer", async (body) => {
    as.answerRegistration = { status: 201, body };
    await expect(signIn()).rejects.toThrow("The authorization server's answer to registering this client could not be read");
    as.answerRegistration = { status: 400, body };
    await expect(signIn()).rejects.toThrow("The authorization server refused to register this client (HTTP 400)");
  });

  it("anything else a renewal throws backs off too (a vault that will not save)", async () => {
    const { signedIn } = await signIn();
    const auth = new McpBearerAuth({ serverName: "docs", config: remote(), vault: () => vault });
    vi.spyOn(vault, "set").mockImplementation(() => { throw new Error("disk full"); });
    for (let i = 0; i < 5; i++) expect(await auth.unauthorized(signedIn.access!, null)).toBe(false);
    expect(refreshGrants()).toBe(1);
    expect(auth.renewalPaused).toBe(true);
  });
});

describe("a registered client id", () => {
  async function register(): Promise<string> {
    const r = await fetch(mcp.url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    await r.arrayBuffer();
    const reach = mcpOAuthReach(remote());
    const discovery = await discoverMcpAuthorization(reach, parseBearerChallenge(r.headers.get("www-authenticate")));
    return (await registerMcpOAuthClient(discovery, REDIRECT, reach)).clientId;
  }

  it("is kept when it is printable ASCII of at most 512 characters", async () => {
    as.answerRegistration = { status: 201, body: { client_id: "c".repeat(512) } };
    expect(await register()).toBe("c".repeat(512));
  });

  it.each(["c".repeat(513), "c".repeat(60_000), "id\r\n&redirect_uri=https://evil.example", "id with spaces", "id‮evil"])("is refused otherwise: %#", async (clientId) => {
    as.answerRegistration = { status: 201, body: { client_id: clientId } };
    await expect(register()).rejects.toThrow(/registered this client under an id that is not one/);
  });
});
