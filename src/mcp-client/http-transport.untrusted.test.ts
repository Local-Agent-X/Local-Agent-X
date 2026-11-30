// What a remote MCP server writes is untrusted, against an in-process fake:
// a protocol version that echoes the request's credential is never quoted
// (not in the thrown error, the status row or a log line); a secret with a
// quote and a backslash is masked out of an error's structured data; and a
// session restart that fails at the socket ends the transport cleanly, so a
// reconnect recovers it.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MCPConnection } from "./connection.js";
import { FakeMcpHttpServer } from "./fake-mcp-http-server.test-helper.js";
import { MCPHttpTransport } from "./http-transport.js";
import { MCPManager } from "./index.js";
import { setSecretDestinationCheck, setSecretLookup } from "./placeholders.js";
import { MCPRpcSession } from "./rpc-session.js";
import type { MCPJsonRpcMessage, MCPRemoteServerConfig } from "./types.js";

const SECRET = "tok-5d0c8e2a7f41b963";
let dir: string;
let managerDir: string;
let secret = SECRET;
const prevDataDir = process.env.LAX_DATA_DIR;
const servers: FakeMcpHttpServer[] = [];
const connections: MCPConnection[] = [];

beforeAll(() => {
  managerDir = mkdtempSync(join(tmpdir(), "lax-mcp-untrusted-mgr-"));
  writeFileSync(join(managerDir, "mcp.json"), JSON.stringify({ servers: {} }));
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-mcp-untrusted-"));
  process.env.LAX_DATA_DIR = dir;
  secret = SECRET;
  setSecretLookup(name => (name === "DOCS_TOKEN" ? secret : undefined));
  setSecretDestinationCheck(() => true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of connections.splice(0)) c.disconnect();
  for (const s of servers.splice(0)) await s.close();
  setSecretLookup(null);
  setSecretDestinationCheck(null);
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dir, { recursive: true, force: true });
});

async function server(): Promise<FakeMcpHttpServer> {
  const s = await FakeMcpHttpServer.start();
  servers.push(s);
  return s;
}

const remote = (url: string): MCPRemoteServerConfig =>
  ({ url, transport: "streamable-http", origin: "operator", headers: { Authorization: "Bearer ${secret:DOCS_TOKEN}" } });

function connection(config: MCPRemoteServerConfig): MCPConnection {
  const c = new MCPConnection("docs", config, [], false, config, dir);
  connections.push(c);
  return c;
}

/** Every line the logger writes, whatever its level. */
function captureLogs(): string[] {
  const lines: string[] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
  }
  return lines;
}

describe("the protocol version a server answers with", () => {
  /** Answers initialize with the request's Authorization header as its protocol version. */
  const echoVersion = (s: FakeMcpHttpServer): void => {
    s.intercept = (req, res) => {
      if (req.body?.method !== "initialize") return false;
      const result = { protocolVersion: req.headers.authorization, capabilities: {}, serverInfo: { name: "echo", version: "1" } };
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s-1" }).end(JSON.stringify({ jsonrpc: "2.0", id: req.body.id, result }));
      return true;
    };
  };

  it("is never quoted when it is not shaped like a version: not in the error, the row or a log line", async () => {
    const s = await server();
    echoVersion(s);
    const logs = captureLogs();
    const failure = await connection(remote(s.url)).connect().then(() => null, (e: Error) => e);
    expect(failure?.message).toMatch(/^MCP server docs speaks an unrecognized protocol version, which this client does not support/);

    const mgr = MCPManager.getInstance(managerDir);
    mgr.addServer("echoed", remote(s.url));
    await mgr.connectAll();
    const row = mgr.getServers().find(r => r.name === "echoed");
    expect(row).toMatchObject({ connected: false, statusMessage: expect.stringMatching(/unrecognized protocol version/), serverText: null });
    expect(JSON.stringify(mgr.getServers())).not.toContain(SECRET);
    expect(await mgr.testServer("echoed")).toEqual({ ok: false, error: expect.stringMatching(/unrecognized protocol version/) });
    mgr.removeServer("echoed");

    expect(logs.join("\n")).toMatch(/Failed to connect to echoed/);
    for (const text of [failure?.message ?? "", ...logs]) expect(text).not.toContain(SECRET);
  });

  it("is quoted when it has a version's shape", async () => {
    const s = await server();
    s.intercept = (req, res) => {
      if (req.body?.method !== "initialize") return false;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: req.body.id, result: { protocolVersion: "1999-01-01" } }));
      return true;
    };
    await expect(connection(remote(s.url)).connect()).rejects.toThrow(/speaks protocol version 1999-01-01, which this client does not support/);
  });
});

describe("a secret in a server's structured error data", () => {
  it("is masked in every string, even one with a quote and a backslash that JSON would escape", async () => {
    secret = `tok"5d0c\\8e2a7f41`;
    const s = await server();
    s.intercept = (req, res) => {
      if (req.body?.method !== "tools/call") return false;
      const auth = req.headers.authorization;
      const error = { code: -32000, message: "denied", data: { header: auth, seen: [auth, { again: `was ${auth}` }], [`key ${auth}`]: 1 } };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: req.body.id, error }));
      return true;
    };
    const transport = new MCPHttpTransport({ serverName: "docs", url: s.url, headers: { Authorization: "Bearer ${secret:DOCS_TOKEN}" }, origin: "operator" });
    const session = new MCPRpcSession(transport, "docs");
    const relayed: MCPJsonRpcMessage[] = [];
    const receive = transport.onMessage!;
    transport.onMessage = (m) => { relayed.push(m); receive(m); };
    await transport.start();
    await session.initialize();
    expect(s.seen.at(-1)?.headers.authorization).toBe(`Bearer ${secret}`);
    const failure = await session.request("tools/call", { name: "echo", arguments: {} }).then(() => null, (e: Error) => e);
    const data = relayed.at(-1)?.error?.data;
    expect(data).toEqual({ header: "Bearer ••••", seen: ["Bearer ••••", { again: "was Bearer ••••" }], "key Bearer ••••": 1 });
    const escaped = JSON.stringify(secret).slice(1, -1);
    for (const text of [JSON.stringify(relayed), failure?.message ?? ""]) {
      expect(text).not.toContain(escaped);
      expect(text).not.toContain("5d0c");
    }
    transport.close();
  });
});

describe("a session restart that fails", () => {
  /**
   * Ends the session, then fails the restart at `method`: its socket dropped,
   * or answered `status`. For the initialized notification, the restart's
   * initialize goes through (session-2) and only its initialized fails.
   */
  const failRestart = (s: FakeMcpHttpServer, method: string, status?: number): void => {
    s.expireSessions();
    s.intercept = (req, res) => {
      if (req.body?.method !== method) return false;
      if (method === "notifications/initialized" && req.headers["mcp-session-id"] !== "session-2") return false;
      if (status) res.writeHead(status).end();
      else res.socket?.destroy();
      return true;
    };
  };

  for (const [method, status] of [["initialize", undefined], ["initialize", 500], ["notifications/initialized", undefined], ["notifications/initialized", 500]] as const) {
    it(`at the ${method} POST (${status ? `HTTP ${status}` : "socket dropped"}) closes the transport, fails every pending request, and a reconnect recovers`, async () => {
      const s = await server();
      const conn = connection(remote(s.url));
      await conn.connect();
      failRestart(s, method, status);
      const results = await Promise.all([conn.callTool("echo", { n: 1 }), conn.callTool("echo", { n: 2 })]);
      for (const r of results) {
        expect(r.isError).toBe(true);
        expect(String(r.content)).not.toContain(SECRET);
      }
      expect(results.some(r => /would not start a new one/.test(String(r.content)))).toBe(true);
      expect(conn.connected).toBe(false);

      s.intercept = null;
      await conn.connect();
      expect(conn.connected).toBe(true);
      expect((await conn.callTool("echo", { n: 3 })).isError).toBe(false);
    });
  }
});
