import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

import { __mcpLocalTrustPathForTests, isMcpTrustedLocally, setMcpLocalTrust } from "./local-trust.js";
import type { MCPSignedManifest, MCPStdioServerConfig } from "./types.js";

describe("MCP local trust ledger", () => {
  it("blocks synced trusted config until the exact config is locally approved", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lax-mcp-local-trust-"));
    const config = { command: "npx", args: ["-y", "example-mcp"], executionMode: "trusted" as const };
    try {
      expect(isMcpTrustedLocally(dataDir, "example", config)).toBe(false);
      setMcpLocalTrust(dataDir, "example", config, true);
      expect(isMcpTrustedLocally(dataDir, "example", config)).toBe(true);
      expect(isMcpTrustedLocally(dataDir, "example", { ...config, args: ["-y", "different-mcp"] })).toBe(false);
      expect(isMcpTrustedLocally(dataDir, "example", { ...config, executionMode: "sandboxed" })).toBe(false);
      expect(isMcpTrustedLocally(dataDir, "example", { ...config, manifest: { changed: true } } as never)).toBe(false);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("stores only a fingerprint in a local file outside mcp.json", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lax-mcp-local-trust-"));
    const config = { command: "node", args: ["server.js"], env: { TOKEN: "${secret:LOCAL}" }, executionMode: "trusted" as const };
    try {
      setMcpLocalTrust(dataDir, "local", config, true);
      const path = __mcpLocalTrustPathForTests(dataDir);
      const raw = readFileSync(path, "utf8");
      expect(path).toBe(join(dataDir, "mcp-local-trust.json"));
      expect(raw).not.toContain("server.js");
      expect(raw).not.toContain("${secret:LOCAL}");
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

const MANIFEST: MCPSignedManifest = {
  schemaVersion: 1,
  serverName: "example",
  version: "1.0.0",
  publisher: "acme",
  command: { kind: "binary", resolvedPath: "/usr/bin/node", sha256: "a".repeat(64) },
  configFingerprint: "b".repeat(64),
  executionMode: "trusted",
  signature: "c".repeat(128),
};

const APPROVED: MCPStdioServerConfig = {
  command: "node",
  args: ["server.js", "--root", "docs"],
  env: { API_URL: "https://one.example", LOG_LEVEL: "info", REGION: "eu" },
  executionMode: "trusted",
  manifest: MANIFEST,
};

describe("an MCP approval covers only the exact config the user approved", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  /** A temp data folder where "example" is approved to run as APPROVED. */
  function approvedDataDir(): string {
    const dataDir = mkdtempSync(join(tmpdir(), "lax-mcp-local-trust-"));
    dirs.push(dataDir);
    expect(resolve(__mcpLocalTrustPathForTests(dataDir)).startsWith(resolve(tmpdir()) + sep)).toBe(true);
    setMcpLocalTrust(dataDir, "example", APPROVED, true);
    expect(isMcpTrustedLocally(dataDir, "example", APPROVED)).toBe(true);
    return dataDir;
  }

  // Every field that decides what runs, written out by hand: a field dropped
  // from the fingerprint fails its rows here.
  const changes: Array<[what: string, change: Partial<MCPStdioServerConfig>]> = [
    ["command: another program", { command: "python" }],
    ["args: an element changed", { args: ["other.js", "--root", "docs"] }],
    ["args: the last element changed", { args: ["server.js", "--root", "/"] }],
    ["args: an element added", { args: ["server.js", "--root", "docs", "--allow-write"] }],
    ["args: an element removed", { args: ["server.js", "--root"] }],
    ["args: the same elements in another order", { args: ["--root", "server.js", "docs"] }],
    ["args: two elements joined into one", { args: ["server.js", "--root docs"] }],
    ["args: all removed", { args: undefined }],
    ["env: NODE_OPTIONS added", { env: { ...APPROVED.env, NODE_OPTIONS: "--require ./injected.js" } }],
    ["env: a value changed", { env: { ...APPROVED.env, API_URL: "https://two.example" } }],
    ["env: a variable renamed", { env: { API_URL: "https://one.example", LOG_LEVEL: "info", ZONE: "eu" } }],
    ["env: a variable removed", { env: { API_URL: "https://one.example", LOG_LEVEL: "info" } }],
    ["env: all removed", { env: undefined }],
    ["executionMode: sandboxed", { executionMode: "sandboxed" }],
    ["executionMode: removed", { executionMode: undefined }],
    ["manifest: another signature", { manifest: { ...MANIFEST, signature: "d".repeat(128) } }],
    ["manifest: another binary", { manifest: { ...MANIFEST, command: { kind: "binary", resolvedPath: "/usr/bin/node", sha256: "e".repeat(64) } } }],
    ["manifest: removed", { manifest: undefined }],
  ];

  it.each(changes)("asks again after a change to %s", (_what, change) => {
    const dataDir = approvedDataDir();
    expect(isMcpTrustedLocally(dataDir, "example", { ...APPROVED, ...change })).toBe(false);
  });

  it("does not approve a server of another name with the same config", () => {
    const dataDir = approvedDataDir();
    expect(isMcpTrustedLocally(dataDir, "other", APPROVED)).toBe(false);
  });

  it("stays approved when the same env variables are written in another order", () => {
    const dataDir = approvedDataDir();
    const reordered = { REGION: "eu", API_URL: "https://one.example", LOG_LEVEL: "info" };
    expect(isMcpTrustedLocally(dataDir, "example", { ...APPROVED, env: reordered })).toBe(true);
  });
});
