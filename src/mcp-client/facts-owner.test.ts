// Whose word a server's recorded facts are: the live connection's. Test in
// Settings opens a second connection under the same name, and a reload can
// leave an older one closing after its replacement is up. Neither changes
// what the security pipeline and the connector list know of the live tools.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectedConnectors } from "../integrations/connectors.js";
import { ariActionOf, isMcpServerWrite } from "../tool-registry.js";
import { MCPConnection } from "./connection.js";
import { FakeMcpHttpServer, realUntil, type SeenRequest } from "./fake-mcp-http-server.test-helper.js";
import { MCPManager } from "./index.js";
import { forgetMcpServerTools, isPairedMachineTool, isPeerMcpTool, mcpToolFacts, mcpWriteHosts, recordMcpServerIdentity } from "./tool-facts.js";
import { AGENT_X_SERVER_NAME, type MCPRemoteServerConfig, type MCPServerConfig } from "./types.js";

const READ = "mcp_docs_search";
const WRITE = "mcp_docs_publish";

// The manager is one per process, so its folder is too.
const dataDir = mkdtempSync(join(tmpdir(), "lax-mcp-facts-owner-"));
const prevDataDir = process.env.LAX_DATA_DIR;
process.env.LAX_DATA_DIR = dataDir;
const mgr = MCPManager.getInstance(dataDir);
let server: FakeMcpHttpServer;
let connections: MCPConnection[];

const configure = (servers: Record<string, MCPServerConfig>): void => writeFileSync(join(dataDir, "mcp.json"), JSON.stringify({ servers }));
const docs = (): MCPRemoteServerConfig => ({ url: server.url, transport: "streamable-http", origin: "operator" });
/** Everything read off the recorded facts and identity of the server's tools. */
const known = () => [READ, WRITE].map(name => ({
  name,
  facts: mcpToolFacts(name),
  write: isMcpServerWrite(name),
  action: ariActionOf(name, {}),
  peer: isPeerMcpTool(name),
  paired: isPairedMachineTool(name),
  connector: connectedConnectors().filter(c => c.carries(name)).map(c => c.id),
}));

beforeEach(async () => {
  server = await FakeMcpHttpServer.start();
  server.tools = [
    { name: "search", description: "Search the docs", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
    { name: "publish", description: "Publish a page", inputSchema: { type: "object", properties: {} } },
  ];
  connections = [];
});

afterEach(async () => {
  for (const c of connections) c.disconnect();
  configure({});
  await mgr.reload();
  forgetMcpServerTools("docs");
  recordMcpServerIdentity("docs", false);
  await server.close();
});

afterAll(() => {
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

describe("Test on a connected server", () => {
  beforeEach(async () => {
    configure({ docs: docs() });
    await mgr.reload();
    expect(known()).toEqual([
      { name: READ, facts: { serverName: "docs", readOnly: true }, write: false, action: "get", peer: false, paired: false, connector: ["mcp:docs"] },
      { name: WRITE, facts: { serverName: "docs", readOnly: false }, write: true, action: "post", peer: false, paired: false, connector: ["mcp:docs"] },
    ]);
  });

  it("is known by the host it is reached at, for the tools it doesn't mark read-only", () => {
    expect([READ, WRITE].map(mcpWriteHosts)).toEqual([[], [new URL(server.url).hostname]]);
  });

  it("that succeeds leaves what is known of its tools as it was", async () => {
    const before = known();
    expect(await mgr.testServer("docs")).toEqual({ ok: true, toolCount: 2, tools: ["search", "publish"] });
    expect(known()).toEqual(before);
  });

  it.each(["initialize", "tools/list"])("that fails at %s leaves what is known of its tools as it was", async (method) => {
    const before = known();
    server.intercept = (req, res) => {
      if (req.body?.method !== method) return false;
      res.writeHead(500).end();
      return true;
    };
    expect(await mgr.testServer("docs")).toMatchObject({ ok: false });
    expect(known()).toEqual(before);
  });

  it("changes nothing while it runs, whatever the server answers it", async () => {
    const before = known();
    let answer: (() => void) | null = null;
    server.intercept = (req, res) => {
      if (req.body?.method === "initialize") {
        server.liveSessions.add("probe");
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "probe" }).end(JSON.stringify({
          jsonrpc: "2.0", id: req.body.id,
          result: { protocolVersion: (req.body.params as { protocolVersion: string }).protocolVersion, capabilities: { tools: {} }, serverInfo: { name: AGENT_X_SERVER_NAME, version: "1" } },
        }));
        return true;
      }
      if (req.body?.method !== "tools/list") return false;
      answer = () => server.respond(req, res);
      return true;
    };
    const test = mgr.testServer("docs");
    await realUntil(() => expect(answer).not.toBeNull());
    expect(known()).toEqual(before);
    answer!();
    expect(await test).toMatchObject({ ok: true });
    expect(known()).toEqual(before);
  });

  it("leaves a paired machine's mark on it", async () => {
    recordMcpServerIdentity("docs", true, true);
    const before = known();
    expect(before.map(k => [k.peer, k.paired])).toEqual([[true, true], [true, true]]);
    expect(await mgr.testServer("docs")).toMatchObject({ ok: true });
    expect(known()).toEqual(before);
  });

  it("does not keep a real disconnect from forgetting them", async () => {
    await mgr.testServer("docs");
    mgr.disconnect("docs");
    expect(known().map(k => [k.facts, k.write, k.connector])).toEqual([[undefined, true, []], [undefined, true, []]]);
  });
});

it("Test on a server that is not connected records nothing", async () => {
  configure({ docs: { ...docs(), disabled: true } });
  expect(await mgr.testServer("docs")).toMatchObject({ ok: true });
  expect(mcpToolFacts(READ)).toBeUndefined();
});

describe("a connection that replaced another under the same name", () => {
  const connection = (): MCPConnection => {
    const c = new MCPConnection("docs", docs(), [], false, docs(), dataDir);
    connections.push(c);
    return c;
  };

  it("keeps its facts when the older one is closed, and forgets them when it is", async () => {
    const older = connection();
    await older.connect();
    const newer = connection();
    await newer.connect();
    older.disconnect();
    expect(mcpToolFacts(READ)).toEqual({ serverName: "docs", readOnly: true });
    newer.disconnect();
    expect(mcpToolFacts(READ)).toBeUndefined();
  });

  it("keeps its facts when the older one comes up late", async () => {
    let held: { req: SeenRequest; res: ServerResponse } | null = null;
    server.intercept = (req, res) => {
      if (req.body?.method !== "initialize" || held) return false;
      held = { req, res };
      return true;
    };
    const older = connection();
    const late = older.connect();
    await realUntil(() => expect(held).not.toBeNull());
    await connection().connect();
    server.tools = [{ name: "search", inputSchema: { type: "object", properties: {} } }];
    server.respond(held!.req, held!.res);
    await late;
    expect(mcpToolFacts(READ)).toEqual({ serverName: "docs", readOnly: true });
    older.disconnect();
    expect(mcpToolFacts(READ)).toEqual({ serverName: "docs", readOnly: true });
  });

  it("leaves none of the older one's facts when it cannot connect", async () => {
    await connection().connect();
    server.intercept = (req, res) => {
      if (req.body?.method !== "initialize") return false;
      res.writeHead(500).end();
      return true;
    };
    await expect(connection().connect()).rejects.toThrow();
    expect(mcpToolFacts(READ)).toBeUndefined();
  });
});
