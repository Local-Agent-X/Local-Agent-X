// What a sign-in to a remote MCP server does once its authorization server no
// longer accepts the client (invalid_client, on a refresh or on the code
// exchange): a client this app registered is forgotten with its tokens, so the
// next Sign in registers another; a client the user configured is kept, and
// the bearer's notice and the log, or the failed sign-in, say it was refused.
// What the server's row shows is not covered here. A refusal of the grant alone, or of the grant type to a
// client the server does know, keeps the registration.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FakeMcpHttpServer } from "./fake-mcp-http-server.test-helper.js";
import { FakeOAuthServer } from "./fake-oauth-server.test-helper.js";
import { McpBearerAuth } from "./oauth-bearer.js";
import { cancelMcpSignIn, mcpSignInStatus, startMcpSignIn } from "./oauth-login.js";
import { loadMcpOAuth, mcpOAuthPrefix, type McpOAuthVault, saveMcpOAuth, setMcpOAuthVault } from "./oauth-tokens.js";
import type { MCPRemoteServerConfig } from "./types.js";

class MemoryVault implements McpOAuthVault {
  readonly values = new Map<string, string>();
  get(name: string): string | undefined { return this.values.get(name); }
  set(name: string, value: string): void { this.values.set(name, value); }
  delete(name: string): boolean { return this.values.delete(name); }
  namesWithPrefix(prefix: string): string[] { return [...this.values.keys()].filter(n => n.startsWith(prefix)); }
}

const CONFIGURED_REFUSED = /refused the OAuth client configured for this server \(invalid_client\)/;

let vault: MemoryVault;
let mcp: FakeMcpHttpServer;
let as: FakeOAuthServer;

beforeEach(async () => {
  vault = new MemoryVault();
  setMcpOAuthVault(vault);
  mcp = await FakeMcpHttpServer.start();
  as = await FakeOAuthServer.start();
  mcp.acceptTokens = new Set();
  mcp.protectedResource = { resource: mcp.url, authorization_servers: [as.issuer] };
  as.onAccessToken = token => { mcp.acceptTokens!.add(token); };
});

afterEach(async () => {
  vi.restoreAllMocks();
  cancelMcpSignIn("docs");
  setMcpOAuthVault(null);
  await as.close();
  await mcp.close();
});

const registeredConfig = (): MCPRemoteServerConfig => ({ url: mcp.url, origin: "operator" });
const configuredConfig = (): MCPRemoteServerConfig => ({ ...registeredConfig(), auth: { type: "oauth", clientId: "my-client" } });

async function start(config: MCPRemoteServerConfig): Promise<URL> {
  const started = await startMcpSignIn("docs", config, { vault, onSignedIn: () => {} });
  if ("error" in started) throw new Error(started.error);
  return new URL(started.authUrl);
}

/** The user approves, and the browser comes back with the code. */
async function approve(authUrl: URL): Promise<void> {
  const clientId = authUrl.searchParams.get("client_id")!;
  // A configured client was registered by hand, for whatever redirect it uses.
  if (clientId === "my-client") as.clients.set(clientId, { redirectUris: [authUrl.searchParams.get("redirect_uri")!] });
  const back = new URL(authUrl.searchParams.get("redirect_uri")!);
  back.searchParams.set("code", as.approve(authUrl.href));
  back.searchParams.set("state", authUrl.searchParams.get("state")!);
  await (await fetch(back)).text();
}

async function signIn(config: MCPRemoteServerConfig): Promise<string> {
  const authUrl = await start(config);
  await approve(authUrl);
  expect(mcpSignInStatus("docs")).toMatchObject({ status: "done" });
  return authUrl.searchParams.get("client_id")!;
}

/** Every token request of `grant` is refused with `error`. */
function refuse(grant: string, error: string): void {
  as.answerToken = form => form.get("grant_type") === grant ? { status: error === "invalid_client" ? 401 : 400, body: { error } } : null;
}

/** The bearer is told of a 401 for the kept token, as a transport tells it, so it renews, and the renewal is refused. */
async function refusedRenewal(config: MCPRemoteServerConfig): Promise<McpBearerAuth> {
  const auth = new McpBearerAuth({ serverName: "docs", config, vault: () => vault });
  expect(await auth.unauthorized(loadMcpOAuth(vault, mcp.url)!.access!, null)).toBe(false);
  expect(auth.needsSignIn).toBe(true);
  return auth;
}

const registrations = (): number => as.requests("/register").length;

describe("a client this app registered, no longer known to the authorization server", () => {
  it("is forgotten when a refresh says so, and the next Sign in registers another and succeeds", async () => {
    const config = registeredConfig();
    const old = await signIn(config);
    refuse("refresh_token", "invalid_client");
    const auth = await refusedRenewal(config);
    expect(auth.renewalNotice).toBeNull();

    // The server lost it; the entry in its place keeps the fake from issuing the same id again.
    as.clients.delete(old);
    as.clients.set("someone-else", { redirectUris: [] });
    const authUrl = await start(config);
    expect(registrations()).toBe(2);
    expect(authUrl.searchParams.get("client_id")).toBe("client-2");
    expect(vault.namesWithPrefix(mcpOAuthPrefix(mcp.url))).toEqual([]);
    await approve(authUrl);
    expect(mcpSignInStatus("docs")).toMatchObject({ status: "done" });
    expect(loadMcpOAuth(vault, mcp.url)?.record.clientId).toBe("client-2");
  });

  it("is forgotten when the code exchange says so, and the next Sign in registers another", async () => {
    const config = registeredConfig();
    await signIn(config);
    refuse("authorization_code", "invalid_client");
    await approve(await start(config));
    expect(registrations()).toBe(1);
    expect(mcpSignInStatus("docs")).toMatchObject({ status: "failed", error: expect.stringMatching(/\(invalid_client\); press Sign in again to register a new one/) });
    expect(vault.namesWithPrefix(mcpOAuthPrefix(mcp.url))).toEqual([]);
    expect((await start(config)).searchParams.get("client_id")).toBe("client-2");
    expect(registrations()).toBe(2);
  });

  it("refused at the code exchange, takes no other client's sign-in with it", async () => {
    const config = registeredConfig();
    await signIn(config);
    const authUrl = await start(config);
    const kept = loadMcpOAuth(vault, mcp.url)!;
    // Another client's sign-in was kept while this one waited in the browser.
    saveMcpOAuth(vault, { ...kept.record, clientId: "newer-client" }, { access: kept.access, refresh: kept.refresh });
    refuse("authorization_code", "invalid_client");
    await approve(authUrl);
    expect(loadMcpOAuth(vault, mcp.url)).toMatchObject({ record: { clientId: "newer-client" }, access: kept.access, refresh: kept.refresh });
  });

  // RFC 6749 section 5.2: invalid_grant is about the sign-in, and unauthorized_client about an authenticated, so known, client.
  for (const error of ["invalid_grant", "unauthorized_client"]) {
    it(`is kept when a refresh is refused with ${error}`, async () => {
      const config = registeredConfig();
      const client = await signIn(config);
      refuse("refresh_token", error);
      await refusedRenewal(config);
      expect(loadMcpOAuth(vault, mcp.url)).toMatchObject({ record: { clientId: client }, access: undefined, refresh: undefined });
      expect((await start(config)).searchParams.get("client_id")).toBe(client);
      expect(registrations()).toBe(1);
    });
  }
});

describe("a client the user configured, refused by the authorization server", () => {
  it("is kept without its tokens when a refresh says so, and the bearer's notice and the log say it was refused", async () => {
    const config = configuredConfig();
    await signIn(config);
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    }
    refuse("refresh_token", "invalid_client");
    const auth = await refusedRenewal(config);
    expect(auth.renewalNotice).toMatch(CONFIGURED_REFUSED);
    expect(lines.filter(l => CONFIGURED_REFUSED.test(l))).toHaveLength(1);
    expect(loadMcpOAuth(vault, mcp.url)).toMatchObject({ record: { clientId: "my-client" }, access: undefined, refresh: undefined });
    const authUrl = await start(config);
    expect(authUrl.searchParams.get("client_id")).toBe("my-client");
    expect(registrations()).toBe(0);
    await approve(authUrl);
    expect(mcpSignInStatus("docs")).toMatchObject({ status: "done" });
    // The new sign-in ends the notice.
    expect(auth.renewalNotice).toBeNull();
  });

  it("is kept when the code exchange says so, and the failure says it was refused", async () => {
    const config = configuredConfig();
    refuse("authorization_code", "invalid_client");
    await approve(await start(config));
    expect(mcpSignInStatus("docs")).toMatchObject({ status: "failed", error: expect.stringMatching(CONFIGURED_REFUSED) });
    expect((await start(config)).searchParams.get("client_id")).toBe("my-client");
    expect(registrations()).toBe(0);
  });
});
