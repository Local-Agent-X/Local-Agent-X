// Reloads that overlap: a Settings route writes mcp.json and reloads at once,
// and the config watcher reloads again a moment later, often while a server is
// still in its handshake. However they overlap, the manager ends in the state
// the newest config describes. The server is the in-process fake, with its
// answers to initialize held until the test lets them go.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MCPConnection } from "./connection.js";
import { FakeMcpHttpServer, realSleep, realUntil } from "./fake-mcp-http-server.test-helper.js";
import { MCPManager } from "./index.js";
import { mcpToolFacts } from "./tool-facts.js";
import type { MCPServerConfig } from "./types.js";

// The manager is one per process, so its folder is too.
const dataDir = mkdtempSync(join(tmpdir(), "lax-mcp-reload-"));
const prevDataDir = process.env.LAX_DATA_DIR;
const mgr = MCPManager.getInstance(dataDir);
let server: FakeMcpHttpServer;
/** Answers to initialize being held; null once they are let go. */
let held: Array<() => void> | null;
/** What the agent's tools were each time the manager said they changed. */
let told: string[][];

const configure = (servers: Record<string, MCPServerConfig>): void => writeFileSync(join(dataDir, "mcp.json"), JSON.stringify({ servers }));
const docs = (extra: Partial<MCPServerConfig> = {}): MCPServerConfig => ({ url: server.url, transport: "streamable-http", origin: "operator", ...extra }) as MCPServerConfig;
const toolNames = (): string[] => mgr.getAllTools().map(t => t.name);
const initializes = (): number => server.posted().filter(m => m === "initialize").length;
const release = (): void => { const waiting = held ?? []; held = null; for (const answer of waiting) answer(); };
const handshakes = (n: number): Promise<void> => realUntil(() => expect(initializes()).toBe(n));

beforeEach(async () => {
  process.env.LAX_DATA_DIR = dataDir;
  server = await FakeMcpHttpServer.start();
  held = [];
  server.intercept = (req, res) => {
    if (req.body?.method !== "initialize" || !held) return false;
    // One whose client hung up is never answered, so it opens no session.
    held.push(() => { if (!res.destroyed) server.respond(req, res); });
    return true;
  };
  told = [];
  mgr.setOnToolsChanged(() => { told.push(toolNames()); });
});

afterEach(async () => {
  release();
  configure({});
  await mgr.reload();
  await server.close();
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
});

/** Connected once, its tools live and known to the dispatch pipeline, and usable. */
async function expectDocsLive(): Promise<void> {
  expect(mgr.listServers()).toEqual([{ name: "docs", connected: true, toolCount: 1 }]);
  expect(toolNames()).toEqual(["mcp_docs_echo"]);
  expect(mcpToolFacts("mcp_docs_echo")).toBeDefined();
  expect((await mgr.getAllTools()[0].execute({ text: "hi" })).isError).toBe(false);
  await realUntil(() => expect(server.liveSessions.size).toBe(1));
}

describe("a reload while another is still connecting", () => {
  it("leaves the server connected, once, with its tools", async () => {
    configure({ docs: docs() });
    const route = mgr.reload();
    await handshakes(1);
    const watcher = mgr.reload();
    await realSleep(50);
    release();
    await Promise.all([route, watcher]);

    await expectDocsLive();
    expect(mgr.getServers()[0]).toMatchObject({ connected: true, statusMessage: null });
    expect(told.at(-1)).toEqual(["mcp_docs_echo"]);
  });

  it("resolves the earlier reload, and tells of its tools, only once the newer one has settled", async () => {
    configure({ docs: docs() });
    const afterRoute = mgr.reload().then(() => mgr.listServers());
    await handshakes(1);
    const watcher = mgr.reload();
    await realSleep(50);
    expect(told).toEqual([]);
    release();
    expect(await afterRoute).toEqual([{ name: "docs", connected: true, toolCount: 1 }]);
    await watcher;
    expect(told.length).toBeGreaterThan(0);
    for (const tools of told) expect(tools).toEqual(["mcp_docs_echo"]);
  });

  it("three in quick succession: the ones waiting become one, which reads the newest config", async () => {
    configure({ docs: docs() });
    const first = mgr.reload();
    await handshakes(1);
    configure({ docs: docs({ disabled: true }) });
    const second = mgr.reload();
    configure({ docs: docs() });
    const third = mgr.reload();
    await handshakes(2);
    release();
    await Promise.all([first, second, third]);

    await expectDocsLive();
    expect(initializes()).toBe(2);
  });

  it("whose config no longer names the server ends with it absent", async () => {
    configure({ docs: docs() });
    const first = mgr.reload();
    await handshakes(1);
    mgr.removeServer("docs");
    const second = mgr.reload();
    await realSleep(50);
    release();
    await Promise.all([first, second]);

    expect(mgr.listServers()).toEqual([]);
    expect(toolNames()).toEqual([]);
    expect(told.at(-1)).toEqual([]);
    expect(mcpToolFacts("mcp_docs_echo")).toBeUndefined();
    expect(initializes()).toBe(1);
    expect(server.liveSessions.size).toBe(0);
    // Added again later, its row carries no failure from the connect that was cut off.
    configure({ docs: docs({ disabled: true }) });
    expect(mgr.getServers()[0]).toMatchObject({ connected: false, statusMessage: null });
  });

  // A caged local server is spawned after a wait, so one cut off during it still comes up.
  it("closes a connection that comes up after it was cut off", async () => {
    release();
    let start = (): void => {};
    const gate = new Promise<void>(resolve => { start = resolve; });
    const connect = MCPConnection.prototype.connect;
    const spy = vi.spyOn(MCPConnection.prototype, "connect").mockImplementationOnce(async function (this: MCPConnection) { await gate; await connect.call(this); });
    try {
      configure({ docs: docs() });
      const first = mgr.reload();
      mgr.removeServer("docs");
      const second = mgr.reload();
      start();
      await Promise.all([first, second]);
    } finally {
      spy.mockRestore();
    }
    expect(initializes()).toBe(1);
    expect(mgr.listServers()).toEqual([]);
    expect(mcpToolFacts("mcp_docs_echo")).toBeUndefined();
    await realUntil(() => expect(server.liveSessions.size).toBe(0));
  });

  it("stops the earlier one from starting servers the newest config turned off", async () => {
    configure({ docs: docs(), later: docs() });
    const first = mgr.reload();
    await handshakes(1);
    configure({ docs: docs(), later: docs({ disabled: true }) });
    const second = mgr.reload();
    await handshakes(2);
    release();
    await Promise.all([first, second]);

    await expectDocsLive();
    expect(initializes()).toBe(2);
  });

  it("runs the newest config even when the earlier one's was unusable", async () => {
    writeFileSync(join(dataDir, "mcp.json"), "{}");
    const first = mgr.reload();
    configure({ docs: docs() });
    release();
    await Promise.all([first, mgr.reload()]);
    await expectDocsLive();

    writeFileSync(join(dataDir, "mcp.json"), "{}");
    await expect(mgr.reload()).rejects.toThrow();
  });
});

describe("a reload during the first connect at startup", () => {
  it("leaves the server connected, once, with its tools", async () => {
    configure({ docs: docs() });
    const startup = mgr.connectAll();
    await handshakes(1);
    const route = mgr.reload();
    await realSleep(50);
    release();
    await Promise.all([startup, route]);
    await expectDocsLive();
  });

  it("a second connect of everything keeps what is already connecting", async () => {
    configure({ docs: docs() });
    const startup = mgr.connectAll();
    await handshakes(1);
    const again = mgr.connectAll();
    await realSleep(50);
    release();
    await Promise.all([startup, again]);
    await expectDocsLive();
    expect(initializes()).toBe(1);
  });
});
