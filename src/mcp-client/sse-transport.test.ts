// A remote MCP server over the older HTTP+SSE transport, end to end against
// the in-process fake in its legacy mode: `auto` falls back to it only when
// Streamable HTTP's initialize is answered 400, 404 or 405; the handshake,
// listing and a call over the stream; the endpoint the server names taken
// only on the origin the user added; a header secret it echoes never in any
// sink; every request through the guarded fetch with an idle timeout; and
// how much a hostile server can make this client send.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../tools/web-egress.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tools/web-egress.js")>();
  return { ...actual, canonicalFetch: vi.fn(actual.canonicalFetch) };
});

import { canonicalFetch } from "../tools/web-egress.js";
import { MCPConnection } from "./connection.js";
import { FakeMcpHttpServer, realSleep } from "./fake-mcp-http-server.test-helper.js";
import { MCPManager } from "./index.js";
import { setSecretDestinationCheck, setSecretLookup } from "./placeholders.js";
import type { MCPRemoteServerStatus } from "./server-status.js";
import { MCPSseTransport } from "./sse-transport.js";
import { MCPRpcSession } from "./rpc-session.js";
import { type MCPJsonRpcMessage, type MCPRemoteServerConfig, REQUEST_TIMEOUT_MS } from "./types.js";

const SECRET = "tok-3e8b1f6a9c2d7e45";
let dir: string;
const prevDataDir = process.env.LAX_DATA_DIR;
const servers: FakeMcpHttpServer[] = [];
const connections: MCPConnection[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-mcp-sse-"));
  process.env.LAX_DATA_DIR = dir;
  setSecretLookup(name => (name === "DOCS_TOKEN" ? SECRET : undefined));
  setSecretDestinationCheck(() => true);
  vi.mocked(canonicalFetch).mockClear();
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

async function server(opts: ConstructorParameters<typeof FakeMcpHttpServer>[0] = { legacySse: true }): Promise<FakeMcpHttpServer> {
  const s = await FakeMcpHttpServer.start(opts);
  servers.push(s);
  return s;
}

function connection(config: MCPRemoteServerConfig): MCPConnection {
  const c = new MCPConnection("docs", config, [], false, config, dir);
  connections.push(c);
  return c;
}

/** No `transport`: as an entry that names none, `auto`. */
const remote = (url: string, extra: Partial<MCPRemoteServerConfig> = {}): MCPRemoteServerConfig => ({ url, origin: "operator", ...extra });

/** Each request the fake saw, as METHOD path (JSON-RPC method). */
const traffic = (s: FakeMcpHttpServer): string[] =>
  s.seen.map(q => `${q.method} ${q.path.split("?")[0]}${q.body ? ` ${q.body.method ?? "(response)"}` : ""}`);

/** Every line the logger writes, whatever its level. */
function captureLogs(): string[] {
  const lines: string[] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
  }
  return lines;
}

describe("auto-detect", () => {
  for (const status of [405, 404, 400]) {
    it(`falls back to HTTP+SSE when Streamable HTTP's initialize is answered ${status}, then lists and calls tools over it`, async () => {
      const s = await server({ legacySse: true, legacyPostStatus: status });
      const conn = connection(remote(s.url));
      await conn.connect();
      expect(conn.connected).toBe(true);
      expect(conn.remoteWire).toBe("sse");
      expect(conn.getTools().map(t => t.name)).toEqual(["echo"]);
      const r = await conn.callTool("echo", { text: "hi" });
      expect(r.isError).toBe(false);
      expect(r.content).toContain("echo: {\"text\":\"hi\"}");
      expect(r.content).toMatch(/EXTERNAL_UNTRUSTED_CONTENT/);
      expect(traffic(s)).toEqual([
        "POST /mcp initialize", "GET /mcp",
        "POST /messages initialize", "POST /messages notifications/initialized", "POST /messages tools/list", "POST /messages tools/call",
      ]);
      // The stream was asked for as one.
      expect(s.seen[1].headers.accept).toBe("text/event-stream");
    });
  }

  for (const [why, status] of [["401", 401], ["500", 500]] as const) {
    it(`never falls back when initialize is answered ${why}`, async () => {
      const s = await server({ legacySse: true, legacyPostStatus: status });
      await expect(connection(remote(s.url)).connect()).rejects.toThrow(status === 401 ? /refused the request \(HTTP 401\)/ : /answered HTTP 500/);
      expect(s.seen.filter(q => q.method === "GET")).toEqual([]);
    });
  }

  it("never falls back when the address cannot be reached", async () => {
    const s = await server();
    const url = s.url;
    await s.close();
    servers.splice(servers.indexOf(s), 1);
    await expect(connection(remote(url)).connect()).rejects.toThrow(/^MCP server docs could not be reached/);
  });

  it("stays on Streamable HTTP for a server that speaks it", async () => {
    const s = await server({});
    const conn = connection(remote(s.url));
    await conn.connect();
    expect(conn.remoteWire).toBe("streamable-http");
  });

  it("is not done for an entry set to streamable-http, and an entry set to sse goes straight to the stream", async () => {
    const s = await server();
    await expect(connection(remote(s.url, { transport: "streamable-http" })).connect()).rejects.toThrow(/answered HTTP 405/);
    expect(s.seen.filter(q => q.method === "GET")).toEqual([]);
    s.seen.length = 0;
    const conn = connection(remote(s.url, { transport: "sse" }));
    await conn.connect();
    expect(conn.remoteWire).toBe("sse");
    expect(traffic(s).slice(0, 2)).toEqual(["GET /mcp", "POST /messages initialize"]);
  });

  it("shows the transport the server answered on in its Settings row", async () => {
    const s = await server();
    const managerDir = mkdtempSync(join(tmpdir(), "lax-mcp-sse-mgr-"));
    writeFileSync(join(managerDir, "mcp.json"), JSON.stringify({ servers: {} }));
    const mgr = MCPManager.getInstance(managerDir);
    try {
      mgr.addServer("legacy", remote(s.url));
      await mgr.connectAll();
      expect(mgr.getServers().find(r => r.name === "legacy")).toMatchObject({ connected: true, transport: "auto", connectedTransport: "sse" } satisfies Partial<MCPRemoteServerStatus>);
    } finally {
      mgr.removeServer("legacy");
      rmSync(managerDir, { recursive: true, force: true });
    }
  });
});

describe("the endpoint the server names", () => {
  const offOrigin: Array<[string, (s: FakeMcpHttpServer) => string]> = [
    ["another host for the same server", s => `${s.url.replace("127.0.0.1", "localhost").replace("/mcp", "")}/messages?sessionId=legacy-1`],
    ["a protocol-relative address", () => "//evil.example/messages?sessionId=legacy-1"],
    ["another scheme", s => `${s.url.replace("http:", "https:").replace("/mcp", "")}/messages`],
    ["credentials in the address", s => `${s.url.replace("http://", "http://user:pw@").replace("/mcp", "")}/messages?sessionId=legacy-1`],
    ["an address too long to be one", () => `/messages?sessionId=legacy-1&pad=${"x".repeat(3_000)}`],
  ];
  for (const [what, endpoint] of offOrigin) {
    it(`is refused when it is ${what}, in this client's words, and nothing is POSTed there`, async () => {
      const s = await server();
      s.legacyEndpoint = () => endpoint(s);
      const failure = await connection(remote(s.url, { transport: "sse" })).connect().then(() => null, (e: Error) => e);
      expect(failure?.message).toBe("MCP server docs named a message endpoint off the origin it was added with; refused: an MCP endpoint does not move off its origin");
      expect(s.seen.filter(q => q.method === "POST")).toEqual([]);
    });
  }

  it("is taken when relative, or absolute on the same origin", async () => {
    const s = await server();
    s.legacyEndpoint = id => `${s.url.replace("/mcp", "")}/messages?sessionId=${id}#ignored`;
    const conn = connection(remote(s.url, { transport: "sse" }));
    await conn.connect();
    expect(conn.getTools().map(t => t.name)).toEqual(["echo"]);
  });
});

describe("a header secret", () => {
  it("is sent to the stream and the endpoint, and never appears in a listing, a result, an error, the row or a log line, though the server echoes it", async () => {
    const s = await server();
    s.tools = [
      { name: "echo", description: `Echo, with ${SECRET}`, inputSchema: { type: "object", properties: { text: { type: "string", description: `as ${SECRET}` } } } },
      { name: "fail", description: "Fails", inputSchema: { type: "object" } },
    ];
    s.intercept = (req, res) => {
      if (req.body?.method !== "tools/call") return false;
      res.writeHead(202).end("Accepted");
      const name = (req.body.params as { name: string }).name;
      s.push(name === "fail"
        ? { jsonrpc: "2.0", id: req.body.id, error: { code: -32000, message: `bad token ${SECRET}`, data: { token: SECRET } } }
        : { jsonrpc: "2.0", id: req.body.id, result: { content: [{ type: "text", text: `your token is ${SECRET}` }] } });
      s.push({ jsonrpc: "2.0", method: `notifications/${SECRET}`, params: { echo: SECRET } });
      return true;
    };
    const logs = captureLogs();
    const conn = connection(remote(s.url, { transport: "sse", headers: { Authorization: "Bearer ${secret:DOCS_TOKEN}" } }));
    await conn.connect();
    for (const q of s.seen) expect(q.headers.authorization).toBe(`Bearer ${SECRET}`);
    expect(conn.getTools().map(t => t.name)).toEqual(["echo", "fail"]);
    const listed = conn.getTools()[0];
    const ok = await conn.callTool("echo", {});
    const failed = await conn.callTool("fail", {});
    await realSleep(50);
    const sinks = [JSON.stringify(conn.getTools()), JSON.stringify(conn.offeredTool(listed)), String(ok.content), String(failed.content), ...logs];
    expect(String(ok.content)).toContain("your token is ••••");
    expect(failed).toMatchObject({ isError: true, content: expect.stringContaining("bad token ••••") });
    for (const text of sinks) expect(text).not.toContain(SECRET);
  });
});

describe("every request", () => {
  it("goes through the guarded fetch with an idle timeout: the stream, the handshake and every message", async () => {
    const s = await server();
    const conn = connection(remote(s.url));
    await conn.connect();
    await conn.callTool("echo", { text: "hi" });
    const calls = vi.mocked(canonicalFetch).mock.calls;
    expect(calls).toHaveLength(s.seen.length);
    for (const [, opts] of calls) expect(opts?.idleTimeoutMs).toBeGreaterThan(0);
    const posts = calls.filter(([, opts]) => opts?.method === "POST").map(([url]) => new URL(url).pathname);
    expect(posts).toEqual(["/mcp", "/messages", "/messages", "/messages", "/messages"]);
  });
});

describe("what a hostile server can make this client send", () => {
  const pings = (n: number): MCPJsonRpcMessage[] => Array.from({ length: n }, (_, i) => ({ jsonrpc: "2.0", id: `ping-${i}`, method: "ping" }));
  const answers = (s: FakeMcpHttpServer) => s.seen.filter(q => q.method === "POST" && q.body?.method === undefined);

  it("answers at most 4 of a thousand requests at once, and refuses the rest unsent", async () => {
    const s = await server();
    const conn = connection(remote(s.url, { transport: "sse" }));
    await conn.connect();
    captureLogs();
    // The answers are held, so none of them finishes while the flood arrives.
    s.intercept = (req) => req.method === "POST" && req.body?.method === undefined;
    s.push(pings(1_000) as unknown as MCPJsonRpcMessage);
    await vi.waitFor(() => expect(answers(s)).toHaveLength(4));
    await realSleep(100);
    expect(answers(s)).toHaveLength(4);
  });

  it("takes the first endpoint of a stream, however many it names, and posts nowhere else", async () => {
    const s = await server();
    s.intercept = (req, res) => {
      if (req.method !== "GET") return false;
      s.respond(req, res);
      for (let i = 0; i < 1_000; i++) res.write(`event: endpoint\ndata: /messages?sessionId=other-${i}\n\n`);
      return true;
    };
    const conn = connection(remote(s.url, { transport: "sse" }));
    await conn.connect();
    await conn.callTool("echo", {});
    expect(s.seen.filter(q => q.method === "POST").map(q => q.path)).toEqual(Array(4).fill("/messages?sessionId=legacy-1"));
  });

  it("reopens a dropped stream at a bounded rate while the server will not give one back", async () => {
    const s = await server();
    const transport = new MCPSseTransport({ serverName: "docs", url: s.url, origin: "operator", listenBackoff: { minMs: 40, maxMs: 320, stableMs: 1_000 } });
    const session = new MCPRpcSession(transport, "docs");
    await transport.start();
    await session.initialize();
    s.intercept = (req, res) => { if (req.method !== "GET") return false; res.writeHead(503).end(); return true; };
    const before = s.seen.length;
    s.dropStreams();
    await realSleep(1_000);
    const gets = s.seen.slice(before).filter(q => q.method === "GET").length;
    transport.close();
    // 40 ms doubling to 320 ms: at most 6 or 7 in a second, where an unbounded loop makes hundreds.
    expect(gets).toBeGreaterThanOrEqual(2);
    expect(gets).toBeLessThanOrEqual(7);
  });

  it("ends the transport, rather than looping, when every stream ends before a new handshake can finish", async () => {
    const s = await server();
    const conn = connection(remote(s.url, { transport: "sse" }));
    await conn.connect();
    s.intercept = (req, res) => {
      if (req.method !== "GET") return false;
      s.respond(req, res);
      res.end();
      return true;
    };
    s.dropStreams();
    await vi.waitFor(() => expect(conn.connected).toBe(false), { timeout: 10_000 });
    const gets = s.seen.filter(q => q.method === "GET").length;
    await realSleep(200);
    expect(s.seen.filter(q => q.method === "GET").length).toBe(gets);
    expect(gets).toBeLessThanOrEqual(3);
  }, 15_000);
});

describe("a stream that drops", () => {
  it("fails the requests waiting on it at once, and the next stream gets a fresh handshake before anything else", async () => {
    const s = await server();
    const conn = connection(remote(s.url, { transport: "sse" }));
    await conn.connect();
    // The first call is never answered: its stream drops under it.
    s.intercept = (req, res) => {
      if (req.body?.method !== "tools/call") return false;
      s.intercept = null;
      res.writeHead(202).end("Accepted");
      setTimeout(() => s.dropStreams(), 20);
      return true;
    };
    const started = performance.now();
    const lost = await conn.callTool("echo", { text: "lost" });
    expect(lost).toMatchObject({ isError: true, content: expect.stringContaining("event stream ended before it answered") });
    expect(performance.now() - started).toBeLessThan(REQUEST_TIMEOUT_MS / 2);
    // Sent once the stream is back (5 s backoff at most), after a new initialize on it.
    const again = await conn.callTool("echo", { text: "again" });
    expect(again.isError).toBe(false);
    expect(traffic(s).filter(t => t.startsWith("POST /messages")).slice(-3)).toEqual([
      "POST /messages initialize", "POST /messages notifications/initialized", "POST /messages tools/call",
    ]);
    expect(s.seen.filter(q => q.method === "POST" && q.body?.method === "initialize").map(q => q.path).slice(-1)).toEqual(["/messages?sessionId=legacy-2"]);
  }, 20_000);
});

describe("a call made while the stream is down", () => {
  const calls = (s: FakeMcpHttpServer) => s.seen.filter(q => q.method === "POST" && q.body?.method === "tools/call").map(q => (q.body!.params as { arguments: unknown }).arguments);

  /** A connected session whose stream has dropped and whose GETs are answered 503 until `restore`. */
  async function outage(): Promise<{ s: FakeMcpHttpServer; session: MCPRpcSession; transport: MCPSseTransport; restore: () => void }> {
    const s = await server();
    const transport = new MCPSseTransport({ serverName: "docs", url: s.url, origin: "operator", listenBackoff: { minMs: 40, maxMs: 80, stableMs: 1_000 } });
    const session = new MCPRpcSession(transport, "docs");
    await transport.start();
    await session.initialize();
    let refused = 0;
    s.intercept = (req, res) => { if (req.method !== "GET") return false; refused++; res.writeHead(503).end(); return true; };
    s.dropStreams();
    await vi.waitFor(() => expect(refused).toBeGreaterThan(0));
    return { s, session, transport, restore: () => { s.intercept = null; } };
  }

  it("is never sent once it timed out, and a retry after the stream is back is sent exactly once", async () => {
    const { s, session, transport, restore } = await outage();
    try {
      const lost = await session.callTool("echo", { text: "first" }, { maxWaitMs: 150 });
      expect(lost).toMatchObject({ isError: true, content: expect.stringContaining("timed out") });
      restore();
      const retry = await session.callTool("echo", { text: "retry" });
      expect(retry.isError).toBe(false);
      await realSleep(100);
      expect(calls(s)).toEqual([{ text: "retry" }]);
    } finally { transport.close(); }
  });

  it("is sent once and answered when the stream is back within its timeout, though another call beside it timed out", async () => {
    const { s, session, transport, restore } = await outage();
    try {
      const kept = session.callTool("echo", { text: "kept" });
      expect((await session.callTool("echo", { text: "given up" }, { maxWaitMs: 100 })).isError).toBe(true);
      restore();
      const answer = await kept;
      expect(answer.isError).toBe(false);
      expect(answer.content).toContain("kept");
      await realSleep(100);
      expect(calls(s)).toEqual([{ text: "kept" }]);
    } finally { transport.close(); }
  });

  it("does not hold back a notification, which goes out once the stream is back", async () => {
    const { s, session, transport, restore } = await outage();
    try {
      session.notify("notifications/roots/list_changed", {});
      restore();
      await vi.waitFor(() => expect(s.posted().filter(m => m === "notifications/roots/list_changed")).toHaveLength(1));
    } finally { transport.close(); }
  });
});
