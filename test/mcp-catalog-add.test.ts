// The MCP server catalog as Settings and the agent reach it: GET
// /api/mcp/catalog serves it, and both the Settings add and
// mcp_add_server({ catalogId }) store exactly the entry an add by hand of the
// same server stores; the agent's is put to the user on a card naming its
// address. Under strict web access its host is not allowed for the user (the
// allowlist is unchanged); Settings and the agent are told which hosts they must allow.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { reasonsOf, type Ask } from "../src/tool-execution/standing-asks.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// An added server is connected at once; these tests stay off the network, so
// a remote server's transport fails the way an unreachable one does.
vi.mock("../src/mcp-client/http-transport.js", () => ({
  MCPHttpTransport: class {
    onMessage = null;
    onClose = null;
    writable = false;
    running = false;
    async start(): Promise<void> { throw new Error("could not be reached: offline in tests"); }
    send(): void {}
    close(): void {}
  },
}));

import { MCPManager, setSecretLookup } from "../src/mcp-client/index.js";
import { __setMcpSandboxBackendForTests } from "../src/mcp-client/connection.js";
import { MCP_SERVER_CATALOG, findMcpCatalogEntry, type MCPCatalogEntry } from "../src/mcp-client/catalog.js";
import { createMcpAdminTools, mcpAddServerGate } from "../src/tools/mcp-admin-tools.js";
import { handleMcpServerRoutes } from "../src/routes/mcp-servers.js";
import { loadEgressConfig } from "../src/security/layer/network-policy.js";
import { getLaxDir } from "../src/lax-data-dir.js";
import type { ServerContext } from "../src/server-context.js";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";

let dataDir: string;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), "lax-mcp-catalog-"));
  writeFileSync(join(dataDir, "mcp.json"), JSON.stringify({ servers: {} }));
  MCPManager.getInstance(dataDir);
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  // Every secret lookup misses, so a local server that needs one is skipped, never spawned.
  setSecretLookup(() => undefined);
  __setMcpSandboxBackendForTests("bwrap");
});

const context = (): ServerContext => ({ dataDir, broadcastAll: () => {} }) as unknown as ServerContext;
const tool = () => createMcpAdminTools().find(t => t.name === "mcp_add_server")!;

async function route(method: string, path: string, body?: unknown) {
  const cap = mockResponse();
  const handled = await handleMcpServerRoutes(method, new URL(`http://test${path}`), mockJsonRequest(body ?? {}), cap.res, context(), "operator");
  return { handled, status: cap.status, body: JSON.parse(cap.body || "{}") as Record<string, unknown> };
}

function stored(name: string): Record<string, unknown> | undefined {
  return JSON.parse(readFileSync(join(dataDir, "mcp.json"), "utf8")).servers[name];
}

/** The fields a person adding `entry` by hand would type, written out from the entry, not from the code under test. */
function byHand(entry: MCPCatalogEntry): Record<string, unknown> {
  if (entry.kind === "stdio") return { command: entry.command, args: [...entry.args], env: { ...entry.env }, executionMode: "sandboxed" };
  const auth = entry.auth;
  return {
    url: entry.url,
    transport: entry.transport,
    ...(typeof auth === "object" ? { headers: { [auth.header]: `Bearer \${secret:${auth.secret}}` } } : {}),
    ...(auth === "oauth" ? { auth: { type: "oauth" } } : {}),
  };
}

function cardFor(args: Record<string, unknown>): string | undefined {
  const ctx: { tc: { id: string; name: string; arguments: string }; args: Record<string, unknown>; asks?: Ask[] } =
    { tc: { id: "tc-card", name: "mcp_add_server", arguments: JSON.stringify(args) }, args };
  mcpAddServerGate(ctx);
  return reasonsOf(ctx.asks);
}

/** Strict web access with `allowlist`, read from this file's own data dir (test/setup/test-env.ts points HOME at a temp one), for `run`. */
async function underStrictWebAccess(allowlist: string[], run: () => Promise<void>): Promise<void> {
  const securityJson = join(getLaxDir(), "security.json");
  const allowlistJson = join(getLaxDir(), "egress-allowlist.json");
  writeFileSync(securityJson, JSON.stringify({ egressMode: "strict" }));
  writeFileSync(allowlistJson, JSON.stringify(allowlist));
  try {
    expect(loadEgressConfig().mode).toBe("strict");
    await run();
  } finally {
    rmSync(securityJson, { force: true });
    rmSync(allowlistJson, { force: true });
  }
  expect(loadEgressConfig().mode).toBe("permissive");
}

describe("GET /api/mcp/catalog", () => {
  it("serves every catalog entry, and no host to allow while web access is open", async () => {
    const r = await route("GET", "/api/mcp/catalog");
    expect(r.handled).toBe(true);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ entries: JSON.parse(JSON.stringify(MCP_SERVER_CATALOG)), hostsToAllow: {} });
  });

  it("under strict web access, names each entry's hosts the allowlist does not cover, sign-in hosts included, and allows none", async () => {
    await underStrictWebAccess(["mcp.linear.app", "*.atlassian.com"], async () => {
      const fileBefore = readFileSync(join(getLaxDir(), "egress-allowlist.json"), "utf8");
      const hosts = (await route("GET", "/api/mcp/catalog")).body.hostsToAllow as Record<string, string[]>;
      expect(hosts.linear).toBeUndefined();
      expect(hosts.atlassian).toBeUndefined();
      expect(hosts.stripe).toEqual(["mcp.stripe.com", "access.stripe.com"]);
      expect(hosts.notion).toEqual(["mcp.notion.com"]);
      // A local entry reaches no host from here.
      expect(Object.keys(hosts).some(id => id.startsWith("reference-"))).toBe(false);
      expect(readFileSync(join(getLaxDir(), "egress-allowlist.json"), "utf8")).toBe(fileBefore);
    });
  });
});

describe("POST /api/mcp/servers { catalogId } (the Settings catalog)", () => {
  const remote = MCP_SERVER_CATALOG.filter(e => e.kind === "remote");

  it.each(remote.map(e => [e.id, e] as const))("stores for %s what the Settings add by its address stores, and tells every tab", async (id, entry) => {
    const broadcasts: unknown[] = [];
    const cap = mockResponse();
    const ctx = { dataDir, broadcastAll: (event: unknown) => { broadcasts.push(event); } } as unknown as ServerContext;
    await handleMcpServerRoutes("POST", new URL("http://test/api/mcp/servers"), mockJsonRequest({ name: `set-${id}`, catalogId: id }), cap.res, ctx, "operator");
    expect(cap.status).toBe(200);
    expect(broadcasts).toEqual([{ type: "settings_changed", settings: { mcpServers: true } }]);
    expect((await route("POST", "/api/mcp/servers", { name: `hand-${id}`, ...byHand(entry) })).status).toBe(200);
    expect(stored(`set-${id}`)).toEqual(stored(`hand-${id}`));
    expect(stored(`set-${id}`)).toMatchObject({ origin: "operator" });
  });

  it("stores a token entry's header as a ${secret:} reference", async () => {
    expect((await route("POST", "/api/mcp/servers", { name: "set-gh-ref", catalogId: "github" })).status).toBe(200);
    expect(stored("set-gh-ref")).toMatchObject({ headers: { Authorization: "Bearer ${secret:GITHUB_TOKEN}" } });
  });

  it("refuses catalogId with any detail it fills in, or an id it does not know, and stores nothing", async () => {
    for (const [i, extra] of [{ url: "https://mcp.example.com/mcp" }, { headers: { Authorization: "Bearer abc" } }, { command: "npx" }, { auth: { type: "none" } }].entries()) {
      const r = await route("POST", "/api/mcp/servers", { name: `set-mixed${i}`, catalogId: "github", ...extra });
      expect(r.status).toBe(400);
      expect(String(r.body.error)).toMatch(/give only name and catalogId/);
      expect(stored(`set-mixed${i}`)).toBeUndefined();
    }
    const unknown = await route("POST", "/api/mcp/servers", { name: "set-ghost", catalogId: "mcp-evil-example" });
    expect(unknown.status).toBe(400);
    expect(stored("set-ghost")).toBeUndefined();
  });
});

describe("mcp_add_server({ catalogId })", () => {
  const remote = MCP_SERVER_CATALOG.filter(e => e.kind === "remote");
  // A local entry with no secret would be spawned on add; the ones that need a secret are skipped for it.
  const stdioWithSecret = MCP_SERVER_CATALOG.filter(e => e.kind === "stdio" && e.requiredSecrets.length > 0);

  it.each(remote.map(e => [e.id, e] as const))("stores for %s what the Settings add by its address stores, as the agent's", async (id, entry) => {
    expect((await tool().execute({ name: `cat-${id}`, catalogId: id })).isError).toBeFalsy();
    expect((await route("POST", "/api/mcp/servers", { name: `man-${id}`, ...byHand(entry) })).status).toBe(200);
    expect(stored(`cat-${id}`)).toEqual({ ...stored(`man-${id}`), origin: "agent" });
  });

  it.each(stdioWithSecret.map(e => [e.id, e] as const))("stores for %s what the agent's add by command stores", async (id, entry) => {
    expect((await tool().execute({ name: `cat-${id}`, catalogId: id })).isError).toBeFalsy();
    expect((await tool().execute({ name: `man-${id}`, ...byHand(entry) })).isError).toBeFalsy();
    expect(stored(`cat-${id}`)).toEqual(stored(`man-${id}`));
  });

  it("stores for a header-signed entry what the agent's own add by address stores", async () => {
    const entry = findMcpCatalogEntry("github")!;
    await tool().execute({ name: "gh-cat", catalogId: "github" });
    await tool().execute({ name: "gh-man", ...byHand(entry) });
    expect(stored("gh-cat")).toEqual(stored("gh-man"));
  });

  it("refuses catalogId with an address, a command or any detail it fills in, and stores nothing", async () => {
    for (const [i, extra] of [{ url: "https://mcp.example.com/mcp" }, { command: "npx" }, { headers: { "X-A": "b" } }, { executionMode: "sandboxed" }].entries()) {
      const r = await tool().execute({ name: `mixed${i}`, catalogId: "linear", ...extra });
      expect(r.isError).toBe(true);
      expect(String(r.content)).toMatch(/give only name and catalogId/);
      expect(stored(`mixed${i}`)).toBeUndefined();
      expect(cardFor({ name: `mixed${i}`, catalogId: "linear", ...extra })).toBeUndefined();
    }
  });

  it("reads a detail sent empty (null, \"\", [] or {}) as left out, as some providers send unused parameters", async () => {
    const r = await tool().execute({ name: "empty-extras", catalogId: "linear", url: null, command: "", headers: {}, args: [], env: null });
    expect(r.isError).toBeFalsy();
    await tool().execute({ name: "only-catalog", catalogId: "linear" });
    expect(stored("empty-extras")).toEqual(stored("only-catalog"));
    expect(cardFor({ name: "lin", catalogId: "linear", url: null })).toBe(cardFor({ name: "lin", catalogId: "linear" }));
    // A catalogId sent empty is left out too: the call is an add by address.
    const byAddress = await tool().execute({ name: "no-catalog", catalogId: null, url: "https://mcp.linear.app/mcp", transport: "streamable-http" });
    expect(byAddress.isError).toBeFalsy();
    expect(stored("no-catalog")).toMatchObject({ url: "https://mcp.linear.app/mcp", origin: "agent" });
  });

  it("tells the agent an OAuth entry is saved and to ask the user to press Sign in, and not to call again", async () => {
    const r = await tool().execute({ name: "oauth-linear", catalogId: "linear" });
    expect(r.isError).toBeFalsy();
    expect(stored("oauth-linear")).toMatchObject({ auth: { type: "oauth" } });
    const said = String(r.content);
    expect(said).toContain("\nThis server needs the user to sign in with OAuth, and LAX holds no sign-in for it. The entry is saved and will connect once the user signs in: ask them to press Sign in on its row under Settings → Tools & Integrations → MCP Servers.");
    expect(said).not.toContain("with the same arguments to connect");
    // A server that does not sign in with OAuth is told nothing about it.
    const plain = await tool().execute({ name: "plain-remote", url: "https://mcp.example.com/mcp" });
    expect(String(plain.content)).toContain("but it is not connected");
    expect(String(plain.content)).not.toContain("OAuth");
  });

  it("puts a local catalog entry that needs no secret to the user, naming the command it runs", () => {
    const entry = findMcpCatalogEntry("reference-puppeteer")!;
    expect(entry.kind === "stdio" && entry.requiredSecrets.length === 0).toBe(true);
    const card = cardFor({ name: "pup", catalogId: "reference-puppeteer" }) ?? "";
    expect(card).toContain("LAX's catalog entry \"reference-puppeteer\"");
    expect(card).toContain("`npx -y @modelcontextprotocol/server-puppeteer`");
    // The same command added by hand, with no secret, is left to its risk tier.
    expect(cardFor({ name: "pup", ...byHand(entry) })).toBeUndefined();
  });

  it("refuses an id the catalog does not have, and stores nothing", async () => {
    const r = await tool().execute({ name: "ghost", catalogId: "mcp-evil-example" });
    expect(r.isError).toBe(true);
    expect(String(r.content)).toMatch(/^No MCP catalog entry "mcp-evil-example"\. Known: linear, /);
    expect(stored("ghost")).toBeUndefined();
    expect(cardFor({ name: "ghost", catalogId: "mcp-evil-example" })).toBeUndefined();
  });

  it("is put to the user on a card naming the entry's address, the card an add by address gets", () => {
    const linear = cardFor({ name: "lin", catalogId: "linear" }) ?? "";
    expect(linear).toContain("\nHost: mcp.linear.app\n");
    expect(linear).toContain("\nAddress: https://mcp.linear.app/mcp\n");
    expect(linear).toBe(cardFor({ name: "lin", url: "https://mcp.linear.app/mcp", transport: "streamable-http" }));
    const github = cardFor({ name: "gh", catalogId: "github" }) ?? "";
    expect(github).toContain("\nAddress: https://api.githubcopilot.com/mcp/\n");
    expect(github).toContain("carry your saved secret GITHUB_TOKEN");
    expect(github).toBe(cardFor({ name: "gh", ...byHand(findMcpCatalogEntry("github")!) }));
  });

  it("under strict web access, leaves the allowlist as it was and tells the agent which host the user must allow", async () => {
    // The real strict policy, read from this file's own data dir.
    const allowlistJson = join(getLaxDir(), "egress-allowlist.json");
    await underStrictWebAccess(["example.org"], async () => {
      const before = [...loadEgressConfig().allowlist];
      const fileBefore = readFileSync(allowlistJson, "utf8");
      const r = await tool().execute({ name: "strict-notion", catalogId: "notion" });
      expect(r.isError).toBeFalsy();
      expect(String(r.content)).toContain("\nWeb access is strict and does not allow mcp.notion.com. Tell the user to allow mcp.notion.com in Settings → Security → Web access as well.");
      // Where allowing the host is all a server waits on, the agent is told to call again after.
      const plain = await tool().execute({ name: "strict-plain", url: "https://mcp.example.com/mcp" });
      expect(String(plain.content)).toContain("Tell the user to allow mcp.example.com in Settings → Security → Web access, then call mcp_add_server again with the same arguments to connect.");
      expect([...loadEgressConfig().allowlist]).toEqual(before);
      expect(readFileSync(allowlistJson, "utf8")).toBe(fileBefore);
    });
    const open = await tool().execute({ name: "open-notion", catalogId: "notion" });
    expect(String(open.content)).not.toContain("Web access is strict");
  });
});
