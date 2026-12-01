// Under strict web access, signing in to a remote MCP server whose
// authorization server is off the allowlist fails with plain words naming the
// host to allow in Settings, and nothing allows it on the user's behalf. A
// renewal whose token endpoint is off the allowlist is never sent, and says
// the same on the server's row. The web-access policy is the real one, in
// strict mode with only mcp.example.com allowed; only the fetch is faked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const calls = vi.hoisted(() => [] as string[]);

vi.mock("../tools/web-egress.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../tools/web-egress.js")>();
  const blocked = (url: string): InstanceType<typeof real.EgressRedirectBlocked> => {
    const host = new URL(url).hostname;
    return new real.EgressRedirectBlocked(url, `Blocked: ${host} is not on the web access allowlist (strict mode).`, { kind: "allow-host", host });
  };
  return {
    ...real,
    canonicalFetch: async (url: string) => {
      calls.push(url);
      if (new URL(url).hostname === "mcp.example.com") {
        return new Response(JSON.stringify({ resource: "https://mcp.example.com/mcp", authorization_servers: ["https://auth.example.com"] }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      throw blocked(url);
    },
  };
});

import { McpBearerAuth } from "./oauth-bearer.js";
import { assertMcpOAuthEgress, discoverMcpAuthorization, McpOAuthError, mcpOAuthReach, strictWebAccessMessage } from "./oauth-discovery.js";
import { loadMcpOAuth, type McpOAuthVault, saveMcpOAuth, setMcpOAuthVault } from "./oauth-tokens.js";
import { mcpServerStatus } from "./server-status.js";
import type { MCPRemoteServerConfig } from "./types.js";

class MemoryVault implements McpOAuthVault {
  readonly values = new Map<string, string>();
  get(name: string): string | undefined { return this.values.get(name); }
  set(name: string, value: string): void { this.values.set(name, value); }
  delete(name: string): boolean { return this.values.delete(name); }
  namesWithPrefix(prefix: string): string[] { return [...this.values.keys()].filter(n => n.startsWith(prefix)); }
}

const prevDataDir = process.env.LAX_DATA_DIR;
let dir: string;

beforeEach(() => {
  calls.length = 0;
  dir = mkdtempSync(join(tmpdir(), "lax-mcp-oauth-strict-"));
  process.env.LAX_DATA_DIR = dir;
  writeFileSync(join(dir, "security.json"), JSON.stringify({ egressMode: "strict" }));
  writeFileSync(join(dir, "egress-allowlist.json"), JSON.stringify(["mcp.example.com"]));
});
afterEach(() => {
  setMcpOAuthVault(null);
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dir, { recursive: true, force: true });
});

describe("strict web access", () => {
  it("refuses the authorization server's host with a message naming the host to allow", async () => {
    const reach = mcpOAuthReach({ url: "https://mcp.example.com/mcp", origin: "operator" });
    const failed = await discoverMcpAuthorization(reach, { resourceMetadata: "https://mcp.example.com/.well-known/oauth-protected-resource/mcp" }).then(() => null, (e: unknown) => e);
    expect(failed).toBeInstanceOf(McpOAuthError);
    expect((failed as Error).message).toBe(
      "Web access allows only the sites you listed, and auth.example.com is not one of them. Allow auth.example.com in Settings → Security → Web access, then sign in again.",
    );
    // One try at the blocked host, never a retry or a way around it.
    expect(calls.filter(u => new URL(u).hostname === "auth.example.com")).toHaveLength(1);
  });

  it("names a token endpoint's host the same way before a sign-in starts", async () => {
    await expect(assertMcpOAuthEgress("https://tokens.example.net/token")).rejects.toThrow(/Allow tokens\.example\.net in Settings → Security → Web access/);
    await expect(assertMcpOAuthEgress("https://mcp.example.com/token")).resolves.toBeUndefined();
  });

  it("a renewal whose token endpoint is off the allowlist is not sent, keeps the sign-in, and names the host on the row", async () => {
    const vault = new MemoryVault();
    setMcpOAuthVault(vault);
    const config: MCPRemoteServerConfig = { url: "https://mcp.example.com/mcp", origin: "operator" };
    saveMcpOAuth(vault, {
      serverUrl: config.url, issuer: "https://auth.example.com", resource: config.url, tokenEndpoint: "https://tokens.example.net/token",
      clientId: "client-1", tokenAuth: "none", registered: true, expiresAt: Date.now() - 1000, issuedAt: Date.now() - 3_600_000,
    }, { access: "at-expired-0123456789", refresh: "rt-kept-0123456789abcdef" });
    const auth = new McpBearerAuth({ serverName: "docs", config, vault: () => vault });
    expect(await auth.bearer()).toBeNull();
    const notice = strictWebAccessMessage("tokens.example.net", "and the sign-in is renewed within a minute");
    expect(auth.renewalNotice).toBe(notice);
    expect(auth.renewalPaused).toBe(true);
    expect(calls).toEqual([]);
    expect(loadMcpOAuth(vault, config.url)?.refresh).toBe("rt-kept-0123456789abcdef");
    const row = mcpServerStatus("docs", config, { connected: true, getTools: () => [], renewalNotice: auth.renewalNotice }, "", false);
    expect(row).toMatchObject({ statusMessage: notice });
  });
});
