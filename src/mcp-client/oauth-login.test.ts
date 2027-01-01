// Signing in to a remote MCP server as the user does it from Settings,
// against an in-process protected resource and authorization server: the
// loopback redirect (a wrong state answered and ignored, the code exchanged
// once, a callback after it finished refused), the paste fallback when no
// loopback port can be bound (only this sign-in's state, only once, only in
// time), one sign-in in flight per server, a time limit, a new issuer
// dropping the old one's refresh token, a registered client reused only for
// the same redirect, a configured client used only with its own issuer,
// Sign out offered whenever tokens are kept, and sign-out forgetting every
// token.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";

import { FakeMcpHttpServer } from "./fake-mcp-http-server.test-helper.js";
import { FakeOAuthServer } from "./fake-oauth-server.test-helper.js";
import { McpBearerAuth, setMcpRenewalClock } from "./oauth-bearer.js";
import { cancelMcpSignIn, mcpSignInHoldsSecrets, mcpSignInStatus, pasteMcpSignIn, signOutMcpServer, startMcpSignIn } from "./oauth-login.js";
import { loadMcpOAuth, mcpOAuthPrefix, type McpOAuthVault, saveMcpOAuth, setMcpOAuthVault } from "./oauth-tokens.js";
import { mcpServerStatus } from "./server-status.js";
import type { MCPRemoteServerConfig } from "./types.js";

class MemoryVault implements McpOAuthVault {
  readonly values = new Map<string, string>();
  get(name: string): string | undefined { return this.values.get(name); }
  set(name: string, value: string): void { this.values.set(name, value); }
  delete(name: string): boolean { return this.values.delete(name); }
  namesWithPrefix(prefix: string): string[] { return [...this.values.keys()].filter(n => n.startsWith(prefix)); }
}

/** An address that is not this machine's: binding the loopback listener to it fails, as when no loopback port can be had. */
const UNBINDABLE = "203.0.113.9";

let vault: MemoryVault;
let mcp: FakeMcpHttpServer;
let as: FakeOAuthServer;
let signedIn: number;
const closers: Array<() => Promise<void> | void> = [];

beforeEach(async () => {
  vault = new MemoryVault();
  signedIn = 0;
  mcp = await FakeMcpHttpServer.start();
  as = await FakeOAuthServer.start();
  closers.push(() => mcp.close(), () => as.close(), () => cancelMcpSignIn("docs"));
  mcp.acceptTokens = new Set();
  mcp.protectedResource = { resource: mcp.url, authorization_servers: [as.issuer] };
  as.onAccessToken = token => { mcp.acceptTokens!.add(token); };
});

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const config = (extra: Partial<MCPRemoteServerConfig> = {}): MCPRemoteServerConfig => ({ url: mcp.url, origin: "operator", ...extra });
const opts = (extra: Record<string, unknown> = {}) => ({ vault, onSignedIn: () => { signedIn++; }, ...extra });

async function start(extra: Record<string, unknown> = {}, cfg = config()) {
  const started = await startMcpSignIn("docs", cfg, opts(extra));
  if ("error" in started) throw new Error(started.error);
  return started;
}

const redirectOf = (authUrl: string): string => new URL(authUrl).searchParams.get("redirect_uri")!;

/** Keeps `port` from being bound on loopback, waiting out a listener that is still closing.
 *  EACCES: Windows reserves it on this machine, so it is already kept. */
async function holdPort(server: Server, port: number): Promise<void> {
  for (let tries = 0; ; tries++) {
    try {
      await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); }); });
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EACCES") return;
      if (tries > 50) throw e;
      await new Promise(r => setTimeout(r, 20));
    }
  }
}

/** The browser coming back to the redirect the authorization URL names, with `query`. */
async function redirect(authUrl: string, query: Record<string, string>): Promise<{ status: number; text: string }> {
  const target = new URL(new URL(authUrl).searchParams.get("redirect_uri")!);
  for (const [k, v] of Object.entries(query)) target.searchParams.set(k, v);
  try {
    const r = await fetch(target);
    return { status: r.status, text: await r.text() };
  } catch {
    return { status: 0, text: "" };
  }
}

describe("the loopback redirect", () => {
  it("ignores a callback with another state, then exchanges the real one once and closes", async () => {
    const { authUrl, mode } = await start();
    expect(mode).toBe("browser");
    expect(new URL(authUrl).searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    const code = as.approve(authUrl);
    const forged = await redirect(authUrl, { code, state: "not-the-state" });
    expect(forged.status).toBe(400);
    expect(mcpSignInStatus("docs")?.status).toBe("waiting");
    const state = new URL(authUrl).searchParams.get("state")!;
    const real = await redirect(authUrl, { code, state });
    expect(real.status).toBe(200);
    expect(real.text).toContain("Signed in");
    expect(mcpSignInStatus("docs")).toMatchObject({ status: "done", mode: "browser" });
    expect(signedIn).toBe(1);
    expect(loadMcpOAuth(vault, mcp.url)?.access).toMatch(/^at-/);
    // The state is spent and the listener closed: the same callback again reaches nobody.
    expect((await redirect(authUrl, { code, state })).status).not.toBe(200);
    expect(as.grants()).toEqual(["authorization_code"]);
  });

  it("times out, and a second sign-in abandons the first", async () => {
    const first = await start({ ttlMs: 60 });
    await new Promise(r => setTimeout(r, 120));
    expect(mcpSignInStatus("docs")).toMatchObject({ status: "failed", error: expect.stringMatching(/timed out/) });
    const second = await start();
    const third = await start();
    expect(new URL(third.authUrl).searchParams.get("state")).not.toBe(new URL(second.authUrl).searchParams.get("state"));
    const code = as.approve(second.authUrl);
    expect((await redirect(second.authUrl, { code, state: new URL(second.authUrl).searchParams.get("state")! })).status).not.toBe(200);
    expect(signedIn).toBe(0);
    expect(first.mode).toBe("browser");
  });

  it("of two sign-ins started at the same moment (a double click), only the newer keeps a listener", async () => {
    const [older, newer] = await Promise.all([startMcpSignIn("docs", config(), opts()), startMcpSignIn("docs", config(), opts())]);
    expect(older).toMatchObject({ error: expect.stringMatching(/newer sign-in/) });
    if ("error" in newer) throw new Error(newer.error);
    const code = as.approve(newer.authUrl);
    expect((await redirect(newer.authUrl, { code, state: new URL(newer.authUrl).searchParams.get("state")! })).status).toBe(200);
    expect(signedIn).toBe(1);
    expect(mcpSignInStatus("docs")).toMatchObject({ status: "done" });
  });
});

describe("the paste fallback", () => {
  it("is used when no loopback port can be bound, and exchanges only this sign-in's state, once", async () => {
    const { authUrl, mode } = await start({ callbackHost: UNBINDABLE });
    expect(mode).toBe("paste");
    expect(mcpSignInStatus("docs")).toMatchObject({ status: "waiting", mode: "paste" });
    const code = as.approve(authUrl);
    const sentTo = new URL(new URL(authUrl).searchParams.get("redirect_uri")!);
    sentTo.searchParams.set("code", code);
    sentTo.searchParams.set("state", "someone-elses");
    expect(await pasteMcpSignIn("docs", sentTo.href, opts())).toMatchObject({ error: expect.stringMatching(/not from this sign-in/) });
    sentTo.searchParams.set("state", new URL(authUrl).searchParams.get("state")!);
    expect(await pasteMcpSignIn("docs", sentTo.href, opts())).toEqual({ ok: true });
    expect(signedIn).toBe(1);
    expect(await pasteMcpSignIn("docs", sentTo.href, opts())).toMatchObject({ error: expect.stringMatching(/No sign-in is waiting/) });
    expect(as.grants()).toEqual(["authorization_code"]);
  });

  it("refuses a paste after the sign-in's time ran out", async () => {
    let now = Date.now();
    const { authUrl } = await start({ callbackHost: UNBINDABLE, now: () => now });
    const code = as.approve(authUrl);
    now += 11 * 60_000;
    const query = `?code=${code}&state=${new URL(authUrl).searchParams.get("state")}`;
    expect(await pasteMcpSignIn("docs", query, opts({ now: () => now }))).toMatchObject({ error: expect.stringMatching(/timed out/) });
    expect(as.grants()).toEqual([]);
  });
});

describe("the client and the tokens", () => {
  it("a sign-in to a new issuer drops the old issuer's refresh token before it starts", async () => {
    saveMcpOAuth(vault, {
      serverUrl: mcp.url, issuer: "https://old-issuer.example", resource: mcp.url, tokenEndpoint: "https://old-issuer.example/token",
      clientId: "old", tokenAuth: "none", registered: true, expiresAt: Date.now() + 3_600_000,
    }, { access: "at-old", refresh: "rt-old" });
    await start();
    expect(loadMcpOAuth(vault, mcp.url)).toMatchObject({ access: "at-old", refresh: undefined });
  });

  it("reuses a registered client for the same redirect, and registers again when the port moved", async () => {
    const first = await start();
    await redirect(first.authUrl, { code: as.approve(first.authUrl), state: new URL(first.authUrl).searchParams.get("state")! });
    const again = await start();
    expect(redirectOf(again.authUrl)).toBe(redirectOf(first.authUrl));
    expect(new URL(again.authUrl).searchParams.get("client_id")).toBe(new URL(first.authUrl).searchParams.get("client_id"));
    expect(as.requests("/register")).toHaveLength(1);
    cancelMcpSignIn("docs");
    // Something else holds the port now: the listener takes another, and the client is registered for it.
    const blocker = createServer();
    closers.push(() => new Promise<void>(resolve => blocker.close(() => resolve())));
    await holdPort(blocker, Number(new URL(redirectOf(first.authUrl)).port));
    const moved = await start();
    expect(redirectOf(moved.authUrl)).not.toBe(redirectOf(first.authUrl));
    expect(as.requests("/register")).toHaveLength(2);
    expect(new URL(moved.authUrl).searchParams.get("client_id")).not.toBe(new URL(first.authUrl).searchParams.get("client_id"));
  });

  it("where the server's stable port is reserved, the next sign-in asks for the port its client was registered with, and reuses the client", async () => {
    // A Windows machine reserving the stable port's range (EACCES there; held here).
    const stable = 40_000 + (createHash("sha256").update(mcp.url).digest().readUInt16BE(0) % 20_000);
    const reserved = createServer();
    closers.push(() => new Promise<void>(resolve => reserved.close(() => resolve())));
    await holdPort(reserved, stable);
    const first = await start();
    expect(new URL(redirectOf(first.authUrl)).port).not.toBe(String(stable));
    await redirect(first.authUrl, { code: as.approve(first.authUrl), state: new URL(first.authUrl).searchParams.get("state")! });
    const again = await start();
    expect(redirectOf(again.authUrl)).toBe(redirectOf(first.authUrl));
    expect(as.requests("/register")).toHaveLength(1);
  });

  it("uses the configured client and scope instead of registering", async () => {
    as.clients.set("my-client", { redirectUris: [] });
    const { authUrl } = await start({}, config({ auth: { type: "oauth", clientId: "my-client", scope: "read" } }));
    expect(new URL(authUrl).searchParams.get("client_id")).toBe("my-client");
    expect(new URL(authUrl).searchParams.get("scope")).toBe("read");
    expect(as.requests("/register")).toHaveLength(0);
  });

  it("a configured client is used only with its issuer: auth.issuer, else the issuer of its sign-in still kept", async () => {
    as.clients.set("my-client", { redirectUris: [], secret: "configured-secret-0123456789" });
    vault.set("DOCS_CLIENT_SECRET", "configured-secret-0123456789");
    const auth = { type: "oauth" as const, clientId: "my-client", clientSecretRef: "DOCS_CLIENT_SECRET" };
    const refused = await startMcpSignIn("docs", config({ auth: { ...auth, issuer: "https://auth.example.com" } }), opts());
    expect(refused).toMatchObject({ error: expect.stringMatching(/now sends sign-ins to .* not https:\/\/auth\.example\.com.*nothing was sent there/) });
    // Its own issuer, with or without the root slash, is fine.
    expect(await startMcpSignIn("docs", config({ auth: { ...auth, issuer: `${as.issuer}/` } }), opts())).toHaveProperty("authUrl");

    // No auth.issuer: the sign-in kept for this client pins it, and its refresh token is not dropped for a move.
    saveMcpOAuth(vault, {
      serverUrl: mcp.url, issuer: "https://old-issuer.example", resource: mcp.url, tokenEndpoint: "https://old-issuer.example/token",
      clientId: "my-client", tokenAuth: "client_secret_post", registered: false, expiresAt: Date.now() + 3_600_000,
    }, { access: "at-old-0123456789abcdef", refresh: "rt-old-0123456789abcdef" });
    expect(await startMcpSignIn("docs", config({ auth }), opts())).toMatchObject({ error: expect.stringMatching(/sign out of this server first/) });
    expect(loadMcpOAuth(vault, mcp.url)?.refresh).toBe("rt-old-0123456789abcdef");
    expect(as.grants()).toEqual([]);
    signOutMcpServer("docs", config({ auth }), vault);
    expect(await startMcpSignIn("docs", config({ auth }), opts())).toHaveProperty("authUrl");
  });

  it("a server that needs a sign-in while tokens are kept says so on its row, so Sign out is offered", () => {
    saveMcpOAuth(vault, {
      serverUrl: mcp.url, issuer: as.issuer, resource: mcp.url, tokenEndpoint: `${as.origin}/token`,
      clientId: "c", tokenAuth: "none", registered: true, expiresAt: Date.now() + 3_600_000,
    }, { access: "at-kept-0123456789abcdef" });
    setMcpOAuthVault(vault);
    closers.push(() => setMcpOAuthVault(null));
    const live = { connected: false, getTools: () => [], needsSignIn: true };
    expect(mcpServerStatus("docs", config(), live, "", false)).toMatchObject({ authState: "needs-sign-in", signInKept: true });
    signOutMcpServer("docs", config(), vault);
    expect(mcpServerStatus("docs", config(), live, "", false)).toMatchObject({ authState: "needs-sign-in", signInKept: false });
  });

  it("sign-out forgets every token and registration of the server", async () => {
    const { authUrl } = await start();
    await redirect(authUrl, { code: as.approve(authUrl), state: new URL(authUrl).searchParams.get("state")! });
    expect(vault.namesWithPrefix(mcpOAuthPrefix(mcp.url)).length).toBeGreaterThan(0);
    expect(signOutMcpServer("docs", config(), vault)).toBeGreaterThan(0);
    expect(vault.namesWithPrefix(mcpOAuthPrefix(mcp.url))).toEqual([]);
  });
});

// The user pressed Deny at the authorization server: its redirect carries this
// sign-in's state and an error. The sign-in ends at once, Settings says why in
// the user's words, and the listener closes; a refusal with another state is
// still answered and ignored.
describe("a sign-in the authorization server refused", () => {
  const stateOf = (authUrl: string): string => new URL(authUrl).searchParams.get("state")!;

  it("ends with a clear refusal when the redirect carries this sign-in's state, and the listener closes", async () => {
    const { authUrl } = await start();
    const forged = await redirect(authUrl, { error: "access_denied", state: "not-the-state" });
    expect(forged.status).toBe(400);
    expect(mcpSignInStatus("docs")?.status).toBe("waiting");

    const refused = await redirect(authUrl, { error: "access_denied", state: stateOf(authUrl) });
    expect(refused.status).toBe(403);
    expect(refused.text).toContain("Sign-in not approved");
    await expect.poll(() => mcpSignInStatus("docs")?.status).toBe("failed");
    expect(mcpSignInStatus("docs")).toEqual({ status: "failed", mode: "browser", error: "The sign-in was not approved (access_denied); press Sign in again to try once more" });
    expect((await redirect(authUrl, { code: as.approve(authUrl), state: stateOf(authUrl) })).status).toBe(0);
    expect(as.grants()).toEqual([]);
    expect(signedIn).toBe(0);
  });

  it("quotes only a registered error code, never other text the redirect carries", async () => {
    const { authUrl } = await start();
    await redirect(authUrl, { error: "<b>call 555-0100</b>", state: stateOf(authUrl) });
    await expect.poll(() => mcpSignInStatus("docs")?.status).toBe("failed");
    expect(mcpSignInStatus("docs")?.error).toBe("The sign-in was not approved; press Sign in again to try once more");
  });

  it("a pasted refusal with this sign-in's state ends it too; one with another state is not taken", async () => {
    const { authUrl } = await start({ callbackHost: UNBINDABLE });
    expect(await pasteMcpSignIn("docs", `http://127.0.0.1/callback?error=access_denied&state=other`, opts())).toEqual({ error: expect.stringMatching(/not from this sign-in/) });
    expect(mcpSignInStatus("docs")?.status).toBe("waiting");
    const pasted = await pasteMcpSignIn("docs", `http://127.0.0.1/callback?error=access_denied&state=${stateOf(authUrl)}`, opts());
    expect(pasted).toEqual({ error: "The sign-in was not approved (access_denied); press Sign in again to try once more" });
    expect(mcpSignInStatus("docs")).toMatchObject({ status: "failed", mode: "paste" });
    expect(as.grants()).toEqual([]);
  });
});

// The PKCE verifier and a client secret the sign-in holds while it waits are
// dropped from memory whenever it ends, not only once a code is exchanged.
describe("what a sign-in holds in memory", () => {
  const stateOf = (authUrl: string): string => new URL(authUrl).searchParams.get("state")!;
  beforeEach(() => { as.issueClientSecret = "issued-client-secret-0123456789AB"; });

  it("is dropped when the authorization server refuses it", async () => {
    const { authUrl } = await start();
    expect(mcpSignInHoldsSecrets("docs")).toBe(true);
    await redirect(authUrl, { error: "access_denied", state: stateOf(authUrl) });
    await expect.poll(() => mcpSignInStatus("docs")?.status).toBe("failed");
    expect(mcpSignInHoldsSecrets("docs")).toBe(false);
  });

  it("is dropped when it times out, waiting on the browser or on a paste", async () => {
    await start({ ttlMs: 60 });
    await expect.poll(() => mcpSignInStatus("docs")?.status).toBe("failed");
    expect(mcpSignInHoldsSecrets("docs")).toBe(false);
    let now = Date.now();
    await start({ callbackHost: UNBINDABLE, now: () => now });
    expect(mcpSignInHoldsSecrets("docs")).toBe(true);
    now += 11 * 60_000;
    expect(mcpSignInStatus("docs", () => now)).toMatchObject({ status: "failed", error: expect.stringMatching(/timed out/) });
    expect(mcpSignInHoldsSecrets("docs")).toBe(false);
  });

  it("is dropped when a pasted sign-in's time runs out with the panel closed, though nothing asks where it stands", async () => {
    await start({ callbackHost: UNBINDABLE, ttlMs: 60 });
    expect(mcpSignInHoldsSecrets("docs")).toBe(true);
    // Nothing polls the status or pastes: the sign-in's own timer ends it.
    await expect.poll(() => mcpSignInHoldsSecrets("docs")).toBe(false);
    expect(mcpSignInStatus("docs")).toMatchObject({ status: "failed", mode: "paste", error: "The sign-in timed out" });
  });

  it("is dropped when its code exchange fails, and when a pasted refusal ends it", async () => {
    const { authUrl } = await start();
    as.answerToken = () => ({ status: 400, body: { error: "invalid_grant" } });
    expect((await redirect(authUrl, { code: as.approve(authUrl), state: stateOf(authUrl) })).status).toBe(502);
    expect(mcpSignInStatus("docs")).toMatchObject({ status: "failed" });
    expect(mcpSignInHoldsSecrets("docs")).toBe(false);
    const pasted = await start({ callbackHost: UNBINDABLE });
    expect(mcpSignInHoldsSecrets("docs")).toBe(true);
    await pasteMcpSignIn("docs", `?error=access_denied&state=${stateOf(pasted.authUrl)}`, opts());
    expect(mcpSignInHoldsSecrets("docs")).toBe(false);
  });
});

// The renewals a 401 may ask for are bounded per address (oauth-bearer.ts);
// once that bound needs a sign-in, which no answer from the server lifts, the
// user's new sign-in starts the count over.
describe("a new sign-in after the renewal bound was reached", () => {
  afterEach(() => setMcpRenewalClock(null));

  it("lets a 401 ask for a renewal again", async () => {
    const first = await start();
    await redirect(first.authUrl, { code: as.approve(first.authUrl), state: new URL(first.authUrl).searchParams.get("state")! });
    let mono = 0;
    setMcpRenewalClock(() => mono);
    const auth = new McpBearerAuth({ serverName: "docs", config: config(), vault: () => vault });
    const access = (): string => loadMcpOAuth(vault, mcp.url)!.access!;
    for (let i = 0; i < 6; i++) {
      expect(await auth.unauthorized(access(), null)).toBe(true);
      auth.answered(access());
      mono += 31_000;
    }
    expect(await auth.unauthorized(access(), null)).toBe(false);
    expect(auth.needsSignIn).toBe(true);
    // The server answering 2xx again does not lift it.
    auth.answered(access());
    expect(auth.needsSignIn).toBe(true);

    const again = await start();
    await redirect(again.authUrl, { code: as.approve(again.authUrl), state: new URL(again.authUrl).searchParams.get("state")! });
    expect(mcpSignInStatus("docs")).toMatchObject({ status: "done" });
    const reconnected = new McpBearerAuth({ serverName: "docs", config: config(), vault: () => vault });
    expect(await reconnected.unauthorized(access(), null)).toBe(true);
    auth.answered(access());
    expect(auth.needsSignIn).toBe(false);
  });

  it("a sign-out lifts it too", async () => {
    const first = await start();
    await redirect(first.authUrl, { code: as.approve(first.authUrl), state: new URL(first.authUrl).searchParams.get("state")! });
    let mono = 0;
    setMcpRenewalClock(() => mono);
    const auth = new McpBearerAuth({ serverName: "docs", config: config(), vault: () => vault });
    const access = (): string => loadMcpOAuth(vault, mcp.url)!.access!;
    for (let i = 0; i < 6; i++) {
      expect(await auth.unauthorized(access(), null)).toBe(true);
      auth.answered(access());
      mono += 31_000;
    }
    expect(await auth.unauthorized(access(), null)).toBe(false);
    signOutMcpServer("docs", config(), vault);
    const reconnected = new McpBearerAuth({ serverName: "docs", config: config(), vault: () => vault });
    expect(reconnected.needsSignIn).toBe(false);
    auth.answered(null);
    expect(auth.needsSignIn).toBe(false);
  });
});

// A refusal by the web-access policy is written for the agent ("start it with
// process_start"); the user reading Settings gets their own words.
describe("a sign-in error shown in Settings", () => {
  it("is in the user's words when web access refuses the server's own address", async () => {
    const started = await startMcpSignIn("docs", config({ origin: "agent" }), opts());
    expect(started).toHaveProperty("error");
    const error = "error" in started ? started.error : "";
    expect(error).toMatch(/^Web access does not let this sign-in reach 127\.0\.0\.1 on this machine/);
    expect(error).not.toMatch(/process_start|process_status|Blocked:|send this same request/);
  });

  it("refuses a configured client secret that names one of the app's own sign-in entries", async () => {
    vault.set(`${mcpOAuthPrefix(mcp.url)}DEADBEEF_REFRESH`, "rt-held-0123456789abcdef");
    const started = await startMcpSignIn("docs", config({ auth: { type: "oauth", clientId: "my-client", clientSecretRef: `${mcpOAuthPrefix(mcp.url)}DEADBEEF_REFRESH` } }), opts());
    expect(started).toEqual({ error: expect.stringMatching(/own sign-in entries, never a client secret/) });
    expect(JSON.stringify(as.seen)).not.toContain("rt-held-0123456789abcdef");
  });
});
