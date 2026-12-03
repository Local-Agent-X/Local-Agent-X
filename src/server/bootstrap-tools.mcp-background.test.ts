// MCP servers connect after the server is up, never in front of it: a server
// still starting (an `npx mcp-remote` subprocess, a remote handshake) must not
// hold the port closed. Its tools join the live surface once it answers.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ToolDefinition } from "../types.js";

const fixtures = vi.hoisted(() => ({
  finishConnecting: null as (() => void) | null,
  failConnecting: null as ((e: Error) => void) | null,
  connected: false,
  watcherStarted: false,
}));

vi.mock("../tools.js", () => ({ allTools: [] }));
vi.mock("../tools/plugins.js", () => ({ BRIDGE_PLUGIN_IDS: new Set<string>(), plugins: [] }));
vi.mock("../plugin-system.js", () => ({
  pluginManager: {
    bindToolSurface: () => undefined,
    bindSecretAvailability: () => undefined,
    discoverSecretRequirements: async () => undefined,
    loadAllEnabled: async () => [],
  },
}));
vi.mock("../mcp-client/index.js", () => ({
  MCPManager: {
    getInstance: () => ({
      connectAll: () => new Promise<void>((resolve, reject) => {
        fixtures.finishConnecting = () => { fixtures.connected = true; resolve(); };
        fixtures.failConnecting = reject;
      }),
      startConfigWatcher: () => { fixtures.watcherStarted = true; },
      getAllTools: () => fixtures.connected
        ? [{
          name: "mcp_scan_get_profile",
          description: "Read the profile",
          parameters: { type: "object", properties: {} },
          execute: async () => "ok",
          mcpServerName: "scan",
          mcpSourceFingerprint: "fp",
          mcpSearchHint: "profile",
        }]
        : [],
      setOnToolsChanged: () => undefined,
      setOnServersChanged: () => undefined,
      disconnectAll: () => undefined,
    }),
  },
}));

import { ToolPolicy } from "../tool-policy/index.js";
import { unifiedRegistry } from "../tools/registry.js";
import { bootstrapTools } from "./bootstrap-tools.js";

const boot = () => bootstrapTools({
  secretsStore: {} as never,
  cronService: {} as never,
  memoryIndex: {} as never,
  dataDir: "C:\\test",
  toolPolicy: new ToolPolicy({ defaultDecision: "deny", rules: [] }),
});

const names = (tools: ToolDefinition[]) => tools.map(t => t.name);
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

beforeEach(() => {
  unifiedRegistry._resetForTesting();
  Object.assign(fixtures, { finishConnecting: null, failConnecting: null, connected: false, watcherStarted: false });
});

afterEach(() => {
  vi.restoreAllMocks();
  unifiedRegistry._resetForTesting();
});

describe("MCP servers at boot", () => {
  it("does not wait for a server that is still connecting", async () => {
    const bundle = await boot();
    expect(fixtures.finishConnecting).not.toBeNull();
    expect(names(bundle.allAgentTools)).not.toContain("mcp_scan_get_profile");
    expect(fixtures.watcherStarted).toBe(false);
  });

  it("adds the server's tools to the live surface once it answers, and only then watches the config", async () => {
    const bundle = await boot();
    fixtures.finishConnecting!();
    await settle();
    expect(names(bundle.allAgentTools)).toContain("mcp_scan_get_profile");
    expect(unifiedRegistry.getMcpTools().map(t => t.name)).toEqual(["mcp_scan_get_profile"]);
    expect(fixtures.watcherStarted).toBe(true);
  });

  it("logs a failed connect pass and leaves the rest of the tools as they were", async () => {
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    }
    const bundle = await boot();
    fixtures.failConnecting!(new Error("spawn npx ENOENT"));
    await settle();
    expect(names(bundle.allAgentTools)).not.toContain("mcp_scan_get_profile");
    expect(lines.join("\n")).toContain("MCP client init failed: spawn npx ENOENT");
  });
});
