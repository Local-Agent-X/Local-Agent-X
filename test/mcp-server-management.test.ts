/**
 * Unit tests for the MCP server-management surface that backs the settings
 * "MCP Servers" card (src/routes/mcp-servers.ts → MCPManager).
 *
 * Covers the three behaviors the UI depends on:
 *   1. getServers() lists EVERY configured server (not just connected ones)
 *      with disabled state, redundant flag, and unresolved-secret info.
 *   2. env values are masked for display — placeholder references pass through,
 *      literal inlined values are hidden so a pasted token never reaches the DOM.
 *   3. setServerDisabled() / addServer() / removeServer() round-trip through the
 *      config file.
 *   4. The DELETE route takes a paired Agent X's token out of the vault with its
 *      entry, and no other vault entry whatever kind of server is removed.
 */

import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";

import { MCPManager } from "../src/mcp-client/index.js";
import { pairedPeerToken, peerTokenSecretName } from "../src/mcp-client/peer-pairing.js";
import { parseRemoteMcpServer } from "../src/mcp-client/remote-config.js";
import type { MCPServerConfig } from "../src/mcp-client/types.js";
import { handleMcpServerRoutes } from "../src/routes/mcp-servers.js";
import { getSecretsStoreSingleton, SecretsStore, setSecretsStoreSingleton } from "../src/secrets.js";
import type { ServerContext } from "../src/server-context.js";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";

async function freshManager() {
  const { MCPManager } = await import("../src/mcp-client/index.js");
  const dir = mkdtempSync(join(tmpdir(), "lax-mcp-test-"));
  return MCPManager.getInstance(dir);
}

describe("MCPManager.getServers — full config view for the settings UI", () => {
  beforeEach(async () => {
    const { setSecretLookup } = await import("../src/mcp-client/index.js");
    const { __setMcpSandboxBackendForTests } = await import("../src/mcp-client/connection.js");
    setSecretLookup(() => undefined);
    __setMcpSandboxBackendForTests(null);
  });

  it("lists every configured server from the default template", async () => {
    const mgr = await freshManager();
    const names = mgr.getServers().map(s => s.name).sort();
    expect(names).toEqual(["github", "postgres"]);
  });

  it("flags a manually-added filesystem server as redundant", async () => {
    // filesystem is no longer seeded in the default template, but the skip
    // guard still applies if a user adds one by hand.
    const mgr = await freshManager();
    mgr.addServer("filesystem", { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem"], disabled: true });
    const fs = mgr.getServers().find(s => s.name === "filesystem")!;
    expect(fs.redundant).toBe(true);
    expect(fs.connected).toBe(false);
    expect(fs.toolCount).toBe(0);
  });

  it("surfaces unresolved ${secret:...} references in missingSecrets", async () => {
    const mgr = await freshManager();
    const gh = mgr.getServers().find(s => s.name === "github")!;
    expect(gh.missingSecrets).toContain("GITHUB_TOKEN");
  });

  it("discloses blocked sandbox defaults and trusted-only platform capability", async () => {
    const mgr = await freshManager();
    expect(mgr.getExecutionCapability()).toEqual({ sandboxSupported: false, sandboxBackend: null, trustedOnly: true });
    const gh = mgr.getServers().find(s => s.name === "github")!;
    expect(gh).toMatchObject({ executionMode: "sandboxed", executionPosture: "blocked", sandboxBackend: null, locallyTrusted: false, manifestTrust: "unsigned", publisher: null });
  });

  it("masks literal env values but passes placeholder references through", async () => {
    const mgr = await freshManager();
    mgr.addServer("custom", { command: "node", args: ["server.js"], env: { RAW: "sk-abc123", REF: "${secret:MY_TOKEN}" } });
    const custom = mgr.getServers().find(s => s.name === "custom")!;
    expect(custom.env.RAW).toBe("••••••••");
    expect(custom.env.REF).toBe("${secret:MY_TOKEN}");
  });
});

describe("MCP settings disclosure", () => {
  it("requires a posture selection and renders blocked/trusted safety language", () => {
    const app = readFileSync(join(process.cwd(), "public/app.html"), "utf8");
    const js = readFileSync(join(process.cwd(), "public/js/settings-mcp.js"), "utf8");
    expect(app).toContain('id="mcp-new-execution"');
    expect(app).toContain("MCP servers are third-party programs, not inherently safe");
    expect(js).toContain("explicitly trusted host processes");
    expect(js).toContain("Blocked: local approval required");
    expect(js).toContain("broad host filesystem access");
    expect(js).toContain("/api/mcp/servers/trust");
    expect(js).toContain("{ name, command, args, env, executionMode, ...(manifest ? { manifest } : {}) }");
    expect(js).toContain("Publisher verified:");
    expect(js).toContain("Manifest blocked:");
  });

  // The row is built by the page's own function, run in a bare context.
  function rowDetail(row: Record<string, unknown>): string {
    const js = readFileSync(join(process.cwd(), "public/js/settings-mcp.js"), "utf8");
    const ctx = vm.createContext({ esc: (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;") });
    vm.runInContext(js, ctx);
    return (ctx as unknown as { mcpRowDetail: (r: Record<string, unknown>) => string }).mcpRowDetail(row);
  }

  it("shows a remote row's address, transport and status, never the local sandbox or signature verdicts", () => {
    const html = rowDetail({ kind: "remote", url: "https://mcp.example.com/mcp", transport: "auto", executionPosture: "remote", statusMessage: "MCP server docs needs your approval to send DOCS_TOKEN to mcp.example.com." });
    expect(html).toContain("https://mcp.example.com/mcp");
    expect(html).toContain("Remote server (auto)");
    expect(html).toContain("needs your approval to send DOCS_TOKEN to mcp.example.com");
    expect(html).not.toMatch(/Blocked|Unsigned|Guarded|undefined/);
    const refused = rowDetail({ kind: "remote", url: "https://mcp.example.com/mcp", transport: "auto", statusMessage: "MCP server docs refused the connect with an error of its own.", serverText: "<i>go away</i>" });
    expect(refused).toContain("The server said: “&lt;i>go away&lt;/i>”");
  });

  it("says how a remote server signs in: its sign-in, the saved secrets its headers name, or nothing", () => {
    const row = { kind: "remote", url: "https://mcp.example.com/mcp", transport: "streamable-http", connectedTransport: "streamable-http" };
    expect(rowDetail({ ...row, authState: "none" })).toContain("Sign-in: none");
    expect(rowDetail({ ...row, authState: "needs-sign-in" })).toContain("Sign-in: needed. Press Sign in to connect.");
    expect(rowDetail({ ...row, authState: "signed-in" })).toContain("Sign-in: signed in.");
    expect(rowDetail({ ...row, authState: "none", headers: { Authorization: "Bearer ${secret:DOCS_TOKEN}" } })).toContain("Sign-in: your saved DOCS_TOKEN in Authorization");
    // A literal the status masked is named by its header, never shown.
    expect(rowDetail({ ...row, authState: "none", headers: { "X-Key": "••••" } })).toContain("Sign-in: sends the X-Key header");
    // Connected over what it was told to use: said once.
    expect(rowDetail(row)).toContain("Remote server (streamable-http)");
    expect(rowDetail({ ...row, transport: "auto", connectedTransport: "sse" })).toContain("Remote server (auto, connected over sse)");
  });

  it("shows why an invalid entry is not used, and a local row as before", () => {
    expect(rowDetail({ kind: "invalid", error: "the entry names both a command and a url" })).toContain("Not used: the entry names both a command and a url");
    const local = rowDetail({ kind: "stdio", command: "npx", args: ["-y", "x"], executionMode: "sandboxed", executionPosture: "blocked", manifestTrust: "unsigned" });
    expect(local).toContain("npx -y x");
    expect(local).toContain("Blocked: guarded child confinement unavailable");
    expect(local).toContain("Unsigned: guarded execution or explicit local trust required");
  });

  it("marks a remote server whose tools changed for review, says what changed, and offers Accept", () => {
    const js = readFileSync(join(process.cwd(), "public/js/settings-mcp.js"), "utf8");
    const ctx = vm.createContext({ esc: (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;") });
    vm.runInContext(js, ctx);
    const page = ctx as unknown as { mcpStatusBadge: (r: Record<string, unknown>) => string };
    const review = { added: ["delete_page"], changed: [], unusable: [], listing: "abc123" };
    const statusMessage = "Tools changed — review. Until you accept, the agent sees only the tools you accepted before.";
    const row = { kind: "remote", url: "https://mcp.example.com/mcp", transport: "auto", connected: true, toolCount: 1, toolReview: review, statusMessage, serverText: "new: <b>delete_page</b>" };
    expect(page.mcpStatusBadge(row)).toContain("TOOLS CHANGED — REVIEW");
    expect(page.mcpStatusBadge({ ...row, toolReview: null })).toContain("CONNECTED — 1 tool");
    expect(rowDetail(row)).toContain(statusMessage);
    // The names are the server's text: quoted as such, and escaped.
    expect(rowDetail(row)).toContain("As the server lists them: “new: &lt;b>delete_page&lt;/b>”");
    // Tools only held as never offered leave nothing to accept.
    expect(page.mcpStatusBadge({ ...row, toolReview: { ...review, added: [], unusable: [{ name: "bad name", reason: "its name is not one a model can call" }] } })).toContain("CONNECTED — 1 tool");
    expect(js).toContain("acceptMcpTools('${esc(s.name)}','${esc(s.toolReview.listing)}')");
    expect(js).toContain("apiPost('/api/mcp/servers/accept-tools', { name, listing })");
  });

  it("marks a remote server that needs a sign-in and offers Sign in, and Sign out whenever a sign-in is kept", () => {
    const signin = readFileSync(join(process.cwd(), "public/js/settings-mcp-signin.js"), "utf8");
    const ctx = vm.createContext({ esc: (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;") });
    vm.runInContext(readFileSync(join(process.cwd(), "public/js/settings-mcp.js"), "utf8"), ctx);
    vm.runInContext(signin, ctx);
    const page = ctx as unknown as { mcpStatusBadge: (r: Record<string, unknown>) => string; mcpSignInButton: (r: Record<string, unknown>) => string };
    const row = { kind: "remote", name: "docs", url: "https://mcp.example.com/mcp", transport: "auto", connected: false, authState: "needs-sign-in" };
    expect(page.mcpStatusBadge(row)).toContain("NEEDS SIGN-IN");
    expect(page.mcpSignInButton(row)).toContain("signInMcpServer('docs')");
    expect(page.mcpSignInButton(row)).not.toContain("signOutOfMcpServer");
    expect(page.mcpSignInButton({ ...row, authState: "signed-in", connected: true, toolCount: 2 })).toContain("signOutOfMcpServer('docs')");
    // Needing a sign-in while tokens are still kept (renewals refused): both, so the tokens can be removed from the row.
    const kept = page.mcpSignInButton({ ...row, signInKept: true });
    expect(kept).toContain("signInMcpServer('docs')");
    expect(kept).toContain("signOutOfMcpServer('docs')");
    expect(page.mcpStatusBadge({ ...row, authState: "signed-in", connected: true, toolCount: 2 })).toContain("CONNECTED — 2 tools");
    expect(page.mcpSignInButton({ ...row, authState: "none" })).toBe("");
    expect(page.mcpSignInButton({ ...row, disabled: true })).toBe("");
    expect(page.mcpSignInButton({ kind: "stdio", name: "gh", authState: "needs-sign-in" })).toBe("");
    // Started only by the user's click, finished by the browser's return or a pasted address.
    expect(signin).toContain("apiPost('/api/mcp/servers/sign-in', { name })");
    expect(signin).toContain("apiPost('/api/mcp/servers/sign-in/paste', { name, url: pasted })");
    expect(signin).toContain("apiPost('/api/mcp/servers/sign-out', { name })");
    // A double click starts one sign-in.
    expect(signin).toContain("if (mcpSignInStarting === name) return;");
    expect(readFileSync(join(process.cwd(), "public/app.html"), "utf8")).toContain('<script src="/js/settings-mcp-signin.js');
  });

  it("names the host the user will sign in at before the link to it, since the server chose that address", () => {
    const inserted: string[] = [];
    const ctx = vm.createContext({
      esc: (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;"),
      URL, clearTimeout,
      document: { getElementById: () => null, body: { insertAdjacentHTML: (_where: string, html: string) => { inserted.push(html); } } },
    });
    vm.runInContext(readFileSync(join(process.cwd(), "public/js/settings-mcp-signin.js"), "utf8"), ctx);
    const page = ctx as unknown as { showMcpSignInPanel: (name: string, authUrl: string, mode: string) => void };
    for (const mode of ["browser", "paste"]) {
      inserted.length = 0;
      page.showMcpSignInPanel("docs", "https://auth.example.com:8443/authorize?client_id=c&state=s", mode);
      const panel = inserted.join("");
      expect(panel).toContain("You will sign in at <strong>auth.example.com:8443</strong>");
      expect(panel.indexOf("You will sign in at")).toBeLessThan(panel.indexOf("<a href="));
    }
    // A non-ASCII host is named as its punycode, the form a look-alike cannot hide behind.
    inserted.length = 0;
    page.showMcpSignInPanel("docs", "https://аuth.example.com/authorize", "browser");
    expect(inserted.join("")).toContain("You will sign in at <strong>xn--uth-5cd.example.com</strong>");
  });
});

describe("MCPManager config mutations", () => {
  it("setServerDisabled flips the flag and persists it", async () => {
    const mgr = await freshManager();
    expect(mgr.setServerDisabled("github", false)).toBe(true);
    expect(mgr.getServers().find(s => s.name === "github")!.disabled).toBe(false);
  });

  it("setServerDisabled returns false for an unknown server", async () => {
    const mgr = await freshManager();
    expect(mgr.setServerDisabled("does-not-exist", true)).toBe(false);
  });

  it("addServer then removeServer round-trips through the config", async () => {
    const mgr = await freshManager();
    mgr.addServer("acme", { command: "npx", args: ["-y", "acme-mcp"], disabled: false });
    expect(mgr.getServers().some(s => s.name === "acme")).toBe(true);
    mgr.removeServer("acme");
    expect(mgr.getServers().some(s => s.name === "acme")).toBe(false);
  });
});

describe("DELETE /api/mcp/servers/<name> and the vault", () => {
  const OFFICE = { name: "office", pin: Array(32).fill("AB").join(":"), token: "laxpeer_made-up-office-token" };
  const STUDIO = { name: "studio", pin: Array(32).fill("CD").join(":"), token: "laxpeer_made-up-studio-token" };
  // The process's one manager and vault, as the other cases use them: set aside for each case here, then put back.
  const shared = MCPManager as unknown as { instance: MCPManager | null };
  let prevManager: MCPManager | null;
  let prevVault: SecretsStore | null;
  let vaultDir: string;
  let mgr: MCPManager;

  beforeEach(() => {
    prevManager = shared.instance;
    prevVault = getSecretsStoreSingleton();
    vaultDir = mkdtempSync(join(tmpdir(), "lax-mcp-delete-vault-"));
    writeFileSync(join(vaultDir, "mcp.json"), JSON.stringify({ servers: {} }));
    setSecretsStoreSingleton(new SecretsStore(vaultDir));
    shared.instance = null;
    mgr = MCPManager.getInstance(vaultDir);
  });

  afterEach(() => {
    mgr.disconnectAll();
    shared.instance = prevManager;
    setSecretsStoreSingleton(prevVault as SecretsStore);
    rmSync(vaultDir, { recursive: true, force: true });
  });

  function remoteEntry(input: Record<string, unknown>): MCPServerConfig {
    const parsed = parseRemoteMcpServer(input, "operator");
    if ("error" in parsed) throw new Error(parsed.error);
    return { ...parsed.config, disabled: true };
  }

  /** What pairing leaves once both owners agreed: the token in the vault, then the entry. Turned off unless `enabledAt` says where to dial. */
  function recordPairedMachine(machine: typeof OFFICE, enabledAt?: string): void {
    getSecretsStoreSingleton()!.appHeldVault().set(peerTokenSecretName(machine.name, machine.pin), machine.token, { service: `Agent X paired as ${machine.name}` });
    const entry = remoteEntry({ url: enabledAt ?? `https://${machine.name}.local:7443/mcp`, peer: true, tlsPin: machine.pin });
    mgr.addServer(machine.name, { ...entry, disabled: enabledAt === undefined });
    expect(pairedPeerToken(machine.name, machine.pin)).toBe(machine.token);
  }

  /** Every value kept, by name, in the vault as opened again from its file. */
  function vaultOnDisk(): Record<string, string | undefined> {
    const store = new SecretsStore(vaultDir);
    const own = store.appHeldVault();
    return Object.fromEntries([
      ...store.list().map(s => [s.name, store.get(s.name)]),
      ...own.list().map(s => [s.name, own.get(s.name)]),
    ]);
  }

  async function call(method: string, path: string) {
    const cap = mockResponse();
    const ctx = { dataDir: vaultDir, broadcastAll: () => {} } as unknown as ServerContext;
    await handleMcpServerRoutes(method, new URL(`http://test${path}`), mockJsonRequest({}), cap.res, ctx, "operator");
    return { status: cap.status, body: JSON.parse(cap.body) as Record<string, unknown> };
  }

  async function listed(): Promise<string[]> {
    const { body } = await call("GET", "/api/mcp/servers");
    return (body.servers as Array<{ name: string }>).map(s => s.name).sort();
  }

  async function deleteServer(name: string): Promise<void> {
    expect(await call("DELETE", `/api/mcp/servers/${name}`)).toMatchObject({ status: 200, body: { ok: true, deleted: name } });
  }

  it("removes the token of a paired machine that is turned off, with its entry", async () => {
    recordPairedMachine(OFFICE);
    expect(await listed()).toEqual(["office"]);
    expect(Object.values(vaultOnDisk())).toEqual([OFFICE.token]);

    await deleteServer("office");

    expect(await listed()).toEqual([]);
    expect(pairedPeerToken(OFFICE.name, OFFICE.pin)).toBeUndefined();
    expect(vaultOnDisk()).toEqual({});
  });

  it("removes the token of a paired machine that is turned on, with its entry", async () => {
    // The machine's address: a loopback port that hangs up on every connection.
    let dials = 0;
    const machine = createServer(socket => { dials++; socket.destroy(); });
    await new Promise<void>(resolve => { machine.listen(0, "127.0.0.1", resolve); });
    try {
      recordPairedMachine(OFFICE, `https://127.0.0.1:${(machine.address() as AddressInfo).port}/mcp`);
      await mgr.reload();
      expect(dials).toBeGreaterThan(0);
      expect(mgr.getServers()).toMatchObject([{ name: "office", disabled: false, peer: { tlsPin: OFFICE.pin } }]);
      const dialsBefore = dials;

      await deleteServer("office");

      expect(await listed()).toEqual([]);
      expect(pairedPeerToken(OFFICE.name, OFFICE.pin)).toBeUndefined();
      expect(vaultOnDisk()).toEqual({});
      expect(dials).toBe(dialsBefore);
    } finally {
      await new Promise(resolve => { machine.close(resolve); });
    }
  });

  it("keeps the token of the other paired machine", async () => {
    recordPairedMachine(OFFICE);
    recordPairedMachine(STUDIO);

    await deleteServer("office");

    expect(await listed()).toEqual(["studio"]);
    expect(pairedPeerToken(STUDIO.name, STUDIO.pin)).toBe(STUDIO.token);
    expect(vaultOnDisk()).toEqual({ [peerTokenSecretName(STUDIO.name, STUDIO.pin)]: STUDIO.token });
  });

  const notPaired: Array<[string, () => MCPServerConfig]> = [
    ["an ordinary remote server", () => remoteEntry({ url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer ${secret:DOCS_TOKEN}" } })],
    ["a local server", () => ({ command: "node", args: ["server.js"], env: { TOKEN: "${secret:DOCS_TOKEN}" }, executionMode: "sandboxed", disabled: true })],
  ];
  it.each(notPaired)("removes %s and leaves every vault entry, the secret it names included", async (_kind, entry) => {
    recordPairedMachine(OFFICE);
    getSecretsStoreSingleton()!.set("DOCS_TOKEN", "made-up-docs-token");
    mgr.addServer("docs", entry());
    expect(await listed()).toEqual(["docs", "office"]);
    const before = vaultOnDisk();
    expect(Object.values(before).sort()).toEqual([OFFICE.token, "made-up-docs-token"].sort());

    await deleteServer("docs");

    expect(await listed()).toEqual(["office"]);
    expect(vaultOnDisk()).toEqual(before);
  });
});
