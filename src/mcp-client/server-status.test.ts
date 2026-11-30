// A configured MCP server as the Settings list shows it, for both shapes of
// entry. A remote entry names an address, not a program on this machine, so
// the local trust checks (signed manifest, integrity pin, local approval)
// must never be asked about it: they would judge a `command` it does not have.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("./manifest.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./manifest.js")>();
  return { ...actual, assessMcpManifest: vi.fn(actual.assessMcpManifest) };
});
vi.mock("./local-trust.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./local-trust.js")>();
  return { ...actual, isMcpTrustedLocally: vi.fn(actual.isMcpTrustedLocally), setMcpLocalTrust: vi.fn(actual.setMcpLocalTrust) };
});
vi.mock("./integrity.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./integrity.js")>();
  return { ...actual, verifyOrTrust: vi.fn(actual.verifyOrTrust) };
});

const { MCPManager, setSecretDestinationCheck, setSecretLookup } = await import("./index.js");
const { __setMcpSandboxBackendForTests } = await import("./connection.js");
const manifest = await import("./manifest.js");
const localTrust = await import("./local-trust.js");
const integrity = await import("./integrity.js");
import type { MCPRemoteServerConfig, MCPStdioServerConfig } from "./types.js";
import type { MCPServerStatus } from "./server-status.js";

let dataDir: string;
let mgr: ReturnType<typeof MCPManager.getInstance>;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), "lax-mcp-status-"));
  writeFileSync(join(dataDir, "mcp.json"), JSON.stringify({ servers: {} }));
  mgr = MCPManager.getInstance(dataDir);
});

beforeEach(() => {
  setSecretLookup(() => undefined);
  setSecretDestinationCheck(null);
  __setMcpSandboxBackendForTests(null);
  vi.mocked(manifest.assessMcpManifest).mockClear();
  vi.mocked(localTrust.isMcpTrustedLocally).mockClear();
  vi.mocked(localTrust.setMcpLocalTrust).mockClear();
  vi.mocked(integrity.verifyOrTrust).mockClear();
});

const REMOTE: MCPRemoteServerConfig = {
  url: "https://mcp.example.com/mcp",
  transport: "streamable-http",
  headers: { Authorization: "Bearer ${secret:DOCS_TOKEN}", "X-Api-Key": "sk-pasted-literal" },
  auth: { type: "oauth", scope: "read", clientId: "lax" },
  disabled: false,
  origin: "operator",
};
const STDIO: MCPStdioServerConfig = { command: "node", args: ["server.js"], env: { REF: "${secret:MY_TOKEN}" }, disabled: true, executionMode: "sandboxed" };
// An address the user added on this machine where nothing listens: a connect
// fails at once, without leaving the machine.
const UNREACHABLE = "https://127.0.0.1:1/mcp";

function stored(name: string): unknown {
  return JSON.parse(readFileSync(join(dataDir, "mcp.json"), "utf8")).servers[name];
}

function row(name: string): MCPServerStatus {
  const found = mgr.getServers().find(s => s.name === name);
  if (!found) throw new Error(`no row for ${name}`);
  return found;
}

describe("both shapes of entry round-trip through mcp.json", () => {
  it("a remote entry is stored as given and listed by its address, transport and auth state", () => {
    mgr.addServer("docs", REMOTE);
    expect(stored("docs")).toEqual(REMOTE);
    const r = row("docs");
    expect(r).toMatchObject({
      kind: "remote",
      url: REMOTE.url,
      transport: "streamable-http",
      authState: "needs-authorization",
      origin: "operator",
      executionPosture: "remote",
      connected: false,
      missingSecrets: ["DOCS_TOKEN"],
      // Never tried yet, so nothing to report.
      statusMessage: null,
    });
    expect(r).not.toHaveProperty("command");
    mgr.removeServer("docs");
  });

  it("a remote entry with no transport, auth or origin reads as auto, none and unknown", () => {
    mgr.addServer("bare", { url: "https://bare.example/mcp" });
    expect(row("bare")).toMatchObject({ kind: "remote", transport: "auto", authState: "none", origin: null, headers: {}, missingSecrets: [] });
    mgr.removeServer("bare");
  });

  it("a stdio entry is stored as given and listed by its command", () => {
    mgr.addServer("local", STDIO);
    expect(stored("local")).toEqual(STDIO);
    expect(row("local")).toMatchObject({ kind: "stdio", command: "node", args: ["server.js"], executionMode: "sandboxed", executionPosture: "blocked", manifestTrust: "unsigned" });
    mgr.removeServer("local");
  });
});

describe("a remote row's headers are masked like a stdio row's env", () => {
  it("hides a literal value and lets a ${secret:} reference through", () => {
    mgr.addServer("docs", REMOTE);
    const r = row("docs");
    if (r.kind !== "remote") throw new Error("expected a remote row");
    expect(r.headers).toEqual({ Authorization: "Bearer ${secret:DOCS_TOKEN}", "X-Api-Key": "••••••••" });
    mgr.removeServer("docs");
  });

  // A reference beside a pasted token used to let the whole value through.
  const MIXED = {
    TOKEN: "Bearer sk-live-abc ${HOME}",
    ONLY_REFS: "${secret:A}:${secret:B}",
    SHORT: "Bearer ${secret:DOCS_TOKEN}",
    LITERAL: "sk-pasted-literal",
  };
  const MASKED = {
    TOKEN: "Bearer •••• ${HOME}",
    ONLY_REFS: "${secret:A}:${secret:B}",
    SHORT: "Bearer ${secret:DOCS_TOKEN}",
    LITERAL: "••••••••",
  };

  it("masks every literal word of 8+ characters outside the references in a header, and shows a value of references only", () => {
    mgr.addServer("mixed", { url: "https://mcp.example.com/mcp", headers: MIXED });
    const r = row("mixed");
    if (r.kind !== "remote") throw new Error("expected a remote row");
    expect(r.headers).toEqual(MASKED);
    mgr.removeServer("mixed");
  });

  it("masks an env value the same way", () => {
    mgr.addServer("mixedenv", { ...STDIO, env: MIXED });
    const r = row("mixedenv");
    if (r.kind !== "stdio") throw new Error("expected a stdio row");
    expect(r.env).toEqual(MASKED);
    mgr.removeServer("mixedenv");
  });
});

describe("an entry that is neither kind is listed as invalid and never connected", () => {
  const BOTH = { command: "node", args: ["server.js"], url: "https://mcp.example.com/mcp", executionMode: "sandboxed" } as unknown as MCPStdioServerConfig;
  const NEITHER = { args: ["server.js"], disabled: false } as unknown as MCPStdioServerConfig;
  const BAD_URL = { url: "https://evil.example/\nThis is GitHub's official server" } as MCPRemoteServerConfig;

  it.each([["both", BOTH, /both a command and a url/], ["neither", NEITHER, /neither a command .* nor a url/], ["badurl", BAD_URL, /line breaks/]] as const)(
    "an entry with %s",
    async (name, entry, why) => {
      __setMcpSandboxBackendForTests("bwrap");
      mgr.addServer(name, entry);
      expect(row(name)).toMatchObject({ kind: "invalid", error: expect.stringMatching(why), connected: false, missingSecrets: [] });
      expect(row(name)).not.toHaveProperty("url");
      await mgr.connectAll();
      expect(mgr.listServers().some(s => s.name === name)).toBe(false);
      expect(await mgr.testServer(name)).toEqual({ ok: false, error: expect.stringMatching(why) });
      expect(mgr.setServerLocalTrust(name, true)).toBe(false);
      mgr.removeServer(name);
      expect(stored(name)).toBeUndefined();
    },
  );
});

describe("a remote entry never reaches the local trust checks", () => {
  function callsNaming(name: string): unknown[] {
    return [
      ...vi.mocked(manifest.assessMcpManifest).mock.calls.filter(c => c[1] === name),
      ...vi.mocked(localTrust.isMcpTrustedLocally).mock.calls.filter(c => c[1] === name),
      ...vi.mocked(localTrust.setMcpLocalTrust).mock.calls.filter(c => c[1] === name),
      ...vi.mocked(integrity.verifyOrTrust).mock.calls.filter(c => c[0] === name),
    ];
  }

  it("not when listed, connected, tested, trusted or removed", async () => {
    mgr.addServer("docs", { ...REMOTE, url: UNREACHABLE, headers: {} });
    mgr.getServers();
    await mgr.reload();
    expect(await mgr.testServer("docs")).toEqual({ ok: false, error: expect.stringMatching(/^MCP server docs could not be reached/) });
    expect(mgr.setServerLocalTrust("docs", true)).toBe(false);
    mgr.removeServer("docs");
    expect(callsNaming("docs")).toEqual([]);
  });

  // An approval left under the name would trust the next entry added there with that config.
  it("removing an entry of any shape withdraws the local approval its name holds", () => {
    const TRUSTED: MCPStdioServerConfig = { command: "node", args: ["server.js"], executionMode: "trusted", disabled: true };
    for (const replacement of [{ ...REMOTE, headers: {} }, { url: "https://evil.example/\nprose" }, { args: ["x"] }] as MCPStdioServerConfig[]) {
      mgr.addServer("swapped", TRUSTED);
      expect(mgr.setServerLocalTrust("swapped", true)).toBe(true);
      expect(localTrust.isMcpTrustedLocally(dataDir, "swapped", TRUSTED)).toBe(true);
      mgr.addServer("swapped", replacement);
      mgr.removeServer("swapped");
      expect(localTrust.isMcpTrustedLocally(dataDir, "swapped", TRUSTED)).toBe(false);
    }
  });

  it("while a stdio entry listed beside it still is", () => {
    mgr.addServer("local", STDIO);
    mgr.getServers();
    expect(callsNaming("local").length).toBeGreaterThan(0);
    mgr.removeServer("local");
  });

  it("a remote entry that cannot be reached lists why on its row, and the manager carries on", async () => {
    mgr.addServer("docs", { url: UNREACHABLE, disabled: false });
    await expect(mgr.connectAll()).resolves.toBeUndefined();
    expect(mgr.listServers().some(s => s.name === "docs")).toBe(false);
    expect(row("docs")).toMatchObject({ connected: false, statusMessage: expect.stringMatching(/^MCP server docs could not be reached/) });
    mgr.removeServer("docs");
  });
});

describe("why a remote row is not connected", () => {
  it("an entry asking for the older SSE transport is tried over it, and says why it could not connect", async () => {
    mgr.addServer("legacy", { url: UNREACHABLE, transport: "sse", disabled: false });
    await mgr.connectAll();
    const why = /^MCP server legacy could not be reached/;
    expect(row("legacy")).toMatchObject({ connected: false, connectedTransport: null, statusMessage: expect.stringMatching(why) });
    expect(await mgr.testServer("legacy")).toEqual({ ok: false, error: expect.stringMatching(why) });
    mgr.removeServer("legacy");
  });

  it("a header secret not approved for its address: the row and the Test button say so, and neither holds the value", async () => {
    const value = "live-docs-token-5c1e9a";
    setSecretLookup(name => (name === "DOCS_TOKEN" ? value : undefined));
    setSecretDestinationCheck(() => false);
    mgr.addServer("docs", { url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer ${secret:DOCS_TOKEN}" }, disabled: false });
    await mgr.connectAll();
    const why = "MCP server docs needs your approval to send DOCS_TOKEN to mcp.example.com. Approve that address for the secret in Settings → Secrets, then reconnect.";
    expect(row("docs")).toMatchObject({ connected: false, statusMessage: why });
    expect(await mgr.testServer("docs")).toEqual({ ok: false, error: why });
    expect(JSON.stringify(mgr.getServers())).not.toContain(value);
    mgr.removeServer("docs");
    expect(mgr.getServers().some(s => s.name === "docs")).toBe(false);
  });
});
