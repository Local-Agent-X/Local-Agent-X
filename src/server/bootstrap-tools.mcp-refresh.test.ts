// The line bootstrap-tools writes when the MCP tool surface is refreshed: a
// refresh a connected server's own re-listing caused is written at most once
// a minute, since the server decides how often that happens; one from this
// side (a reload, a config change) is written every time.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MCPToolsChangedCause } from "../mcp-client/index.js";

const fixtures = vi.hoisted(() => ({ onToolsChanged: null as ((cause: MCPToolsChangedCause) => void) | null }));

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
      connectAll: async () => undefined,
      startConfigWatcher: () => undefined,
      getAllTools: () => [],
      setOnToolsChanged: (cb: (cause: MCPToolsChangedCause) => void) => { fixtures.onToolsChanged = cb; },
      setOnServersChanged: () => undefined,
      disconnectAll: () => undefined,
    }),
  },
}));

import { MCP_SERVER_DRIVEN_LOG_INTERVAL_MS } from "../mcp-client/server-text.js";
import { ToolPolicy } from "../tool-policy/index.js";
import { unifiedRegistry } from "../tools/registry.js";
import { bootstrapTools } from "./bootstrap-tools.js";

let lines: string[];

beforeEach(async () => {
  unifiedRegistry._resetForTesting();
  fixtures.onToolsChanged = null;
  // The log measures its interval with performance.now(); Date is faked too, so a test can move the wall clock alone.
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  await bootstrapTools({
    secretsStore: {} as never,
    cronService: {} as never,
    memoryIndex: {} as never,
    dataDir: "C:\\test",
    toolPolicy: new ToolPolicy({ defaultDecision: "deny", rules: [] }),
  });
  lines = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  unifiedRegistry._resetForTesting();
});

const refreshed = () => lines.filter(l => l.includes("tool surface refreshed"));

describe("the MCP tool surface refreshed line", () => {
  it("is written at most once a minute when servers' re-listings cause the refreshes, the next line counting the ones folded", () => {
    for (let i = 0; i < 50; i++) fixtures.onToolsChanged!("server-relist");
    expect(refreshed()).toHaveLength(1);
    vi.advanceTimersByTime(MCP_SERVER_DRIVEN_LOG_INTERVAL_MS);
    fixtures.onToolsChanged!("server-relist");
    expect(refreshed()).toHaveLength(2);
    expect(refreshed()[1]).toContain("(49 more like it since the last such line)");
  });

  it("keeps its minute on a monotonic clock: a wall-clock jump back does not silence it, nor one ahead let a line through early", () => {
    fixtures.onToolsChanged!("server-relist");
    expect(refreshed()).toHaveLength(1);
    // The wall clock goes back an hour while a minute passes: the next line is still written.
    vi.setSystemTime(Date.now() - 3_600_000);
    vi.advanceTimersByTime(MCP_SERVER_DRIVEN_LOG_INTERVAL_MS);
    fixtures.onToolsChanged!("server-relist");
    expect(refreshed()).toHaveLength(2);
    // It jumps two hours ahead with no time passing: the line after waits out its minute.
    vi.setSystemTime(Date.now() + 7_200_000);
    fixtures.onToolsChanged!("server-relist");
    expect(refreshed()).toHaveLength(2);
    vi.advanceTimersByTime(MCP_SERVER_DRIVEN_LOG_INTERVAL_MS);
    fixtures.onToolsChanged!("server-relist");
    expect(refreshed()).toHaveLength(3);
  });

  it("is written every time a reload or config change causes the refresh, whatever the servers did", () => {
    fixtures.onToolsChanged!("server-relist");
    fixtures.onToolsChanged!("server-relist");
    fixtures.onToolsChanged!("local");
    fixtures.onToolsChanged!("local");
    expect(refreshed()).toHaveLength(3);
    expect(refreshed().filter(l => l.includes("more like it"))).toEqual([]);
  });
});
