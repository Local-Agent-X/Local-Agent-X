// The serve listener over a real socket: what it binds, what it refuses before
// a token is read (a web page's Origin, another Host, another path, a GET, a
// body past the cap, a source address off this computer, serving turned off),
// the token and its own flood guard, sessions bound to the peer that opened
// them, DELETE, that a peer token is nothing to the UI server, and that a tool
// call runs with the peer that made it, as one JSON body or as an event stream
// of progress counts and then the result.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

import { PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from "../mcp-client/types.js";
import { RBACManager } from "../rbac.js";
import { authorizeRequest } from "../server/request-auth.js";
import { getAuthFloodGuard } from "../server-utils.js";
import type { LAXConfig } from "../types.js";
import { readMcpServeConfig, writeMcpServeConfig } from "./config.js";
import { createServeRequestHandler, type McpServeListener, type McpServing, SERVE_BODY_CAP_BYTES, startMcpServeListener, startMcpServing } from "./listener.js";
import { issuePeerToken, revokePeer, ServeFloodGuard } from "./peer-auth.js";
import type { ServedToolRunner } from "./rpc-server.js";

interface Reply { status: number; headers: Record<string, string | string[] | undefined>; body: string }

let dir: string;
let listener: McpServeListener | null = null;
let serving: McpServing | null = null;
/** The served tools, as a stand-in that answers with the peer and the arguments it was given. */
const tools = vi.fn<ServedToolRunner>(async (peer, name, args) => ({ content: [{ type: "text", text: `${name} for ${peer.name}: ${JSON.stringify(args)}` }] }));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-mcp-serve-"));
  tools.mockClear();
});
afterEach(async () => {
  await listener?.close();
  await serving?.close();
  listener = null;
  serving = null;
  rmSync(dir, { recursive: true, force: true });
});

/** A listener on a free port, with the setting turned on at that port (the listener answers nothing otherwise). */
async function serve(guard?: ServeFloodGuard): Promise<number> {
  listener = await startMcpServeListener({ port: 0, dataDir: dir, floodGuard: guard, tools });
  writeMcpServeConfig({ ...readMcpServeConfig(dir), enabled: true, port: listener.port }, dir);
  return listener.port;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

function call(port: number, opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string | Buffer }): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method: opts.method ?? "POST", path: opts.path ?? "/mcp", headers: { "Content-Type": "application/json", ...opts.headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf-8") }));
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}

const rpc = (method: string, params: unknown = {}, id: number | null = 1) => JSON.stringify({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, params });
const bearer = (token: string, extra: Record<string, string> = {}) => ({ Authorization: `Bearer ${token}`, ...extra });

async function openSession(port: number, token: string, version = PROTOCOL_VERSION): Promise<string> {
  const r = await call(port, { headers: bearer(token), body: rpc("initialize", { protocolVersion: version, capabilities: {}, clientInfo: { name: "t", version: "1" } }) });
  expect(r.status).toBe(200);
  return r.headers["mcp-session-id"] as string;
}

describe("the listener", () => {
  it("binds 127.0.0.1 only", async () => {
    const port = await serve();
    expect(listener!.address).toBe("127.0.0.1");
    await expect(new Promise((resolve, reject) => {
      const req = request({ host: "::1", port, method: "POST", path: "/mcp" }, resolve);
      req.on("error", reject);
      req.end();
    })).rejects.toThrow();
  });

  it("serves /mcp only: /api, /pair and the root are 404, GET is 405", async () => {
    const { token } = issuePeerToken("machine", "Office PC", dir);
    const port = await serve();
    for (const path of ["/api/settings", "/api/mcp", "/pair", "/", "/mcp/x"]) expect((await call(port, { path, headers: bearer(token), body: rpc("ping") })).status, path).toBe(404);
    const get = await call(port, { method: "GET", headers: bearer(token) });
    expect(get.status).toBe(405);
    expect(get.headers.allow).toBe("POST, DELETE");
    expect((await call(port, { method: "PUT", headers: bearer(token), body: "{}" })).status).toBe(405);
  });

  it("refuses any request carrying an Origin header, whatever it names, before reading a token", async () => {
    const { token } = issuePeerToken("machine", "Office PC", dir);
    const port = await serve();
    for (const origin of ["http://evil.example", `http://127.0.0.1:${port}`, "null"]) {
      expect((await call(port, { headers: bearer(token, { Origin: origin }), body: rpc("initialize") })).status).toBe(403);
    }
  });

  it("requires the Host header to name the listener", async () => {
    const { token } = issuePeerToken("machine", "Office PC", dir);
    const port = await serve();
    expect((await call(port, { headers: bearer(token, { Host: "attacker.example" }), body: rpc("initialize") })).status).toBe(421);
    expect((await call(port, { headers: bearer(token, { Host: `127.0.0.1:${port + 1}` }), body: rpc("initialize") })).status).toBe(421);
    expect((await call(port, { headers: bearer(token, { Host: `localhost:${port}` }), body: rpc("initialize") })).status).toBe(200);
  });

  it("refuses a body past the cap", async () => {
    const { token } = issuePeerToken("machine", "Office PC", dir);
    const port = await serve();
    const big = rpc("initialize", { pad: "x".repeat(SERVE_BODY_CAP_BYTES) });
    expect((await call(port, { headers: bearer(token), body: big })).status).toBe(413);
  });

  it("refuses a source address off this computer, before reading a token", async () => {
    const { token } = issuePeerToken("machine", "Office PC", dir);
    const guard = new ServeFloodGuard();
    const handle = createServeRequestHandler(() => 7017, dir, guard, tools);
    const req = Object.assign(new EventEmitter(), { method: "POST", url: "/mcp", headers: { host: "127.0.0.1:7017", authorization: `Bearer ${token}` }, socket: { remoteAddress: "192.168.1.20" } }) as unknown as IncomingMessage;
    let status = 0;
    const res = { headersSent: false, writeHead: (s: number) => { status = s; }, end: () => undefined } as unknown as ServerResponse;
    await handle(req, res);
    expect(status).toBe(403);
    expect(guard.lockedFor("192.168.1.20")).toBe(0);
  });

  it("answers nothing the moment the setting turns serving off or moves its port", async () => {
    const { token } = issuePeerToken("machine", "Office PC", dir);
    const port = await serve();
    const session = await openSession(port, token);
    const ping = () => call(port, { headers: bearer(token, { "Mcp-Session-Id": session }), body: rpc("ping") });
    writeMcpServeConfig({ ...readMcpServeConfig(dir), enabled: false }, dir);
    expect((await ping()).status).toBe(503);
    writeMcpServeConfig({ ...readMcpServeConfig(dir), enabled: true, port: port === 65535 ? port - 1 : port + 1 }, dir);
    expect((await ping()).status).toBe(503);
    writeMcpServeConfig({ ...readMcpServeConfig(dir), enabled: true, port }, dir);
    expect((await ping()).status).toBe(200);
  });
});

describe("tokens", () => {
  it("answers no token, a wrong one and a revoked one 401", async () => {
    const { token, peer } = issuePeerToken("machine", "Office PC", dir);
    const port = await serve();
    expect((await call(port, { body: rpc("initialize") })).status).toBe(401);
    expect((await call(port, { headers: bearer("laxpeer_wrong"), body: rpc("initialize") })).headers["www-authenticate"]).toBe("Bearer");
    const cfg = readMcpServeConfig(dir);
    writeMcpServeConfig({ ...cfg, peers: cfg.peers.filter((p) => p.id !== peer.id) }, dir);
    expect((await call(port, { headers: bearer(token), body: rpc("initialize") })).status).toBe(401);
  });

  it("a caller flooding a dead token gets 429 while an approved peer at the same address is still served, and the UI server's guard is untouched", async () => {
    getAuthFloodGuard().clear();
    const { token } = issuePeerToken("machine", "Office PC", dir);
    const revoked = issuePeerToken("local-app", "Old hub", dir);
    revokePeer(revoked.peer.id, dir);
    const port = await serve(new ServeFloodGuard({ maxFailures: 5 }));
    for (let i = 0; i < 5; i++) expect((await call(port, { headers: bearer(revoked.token), body: rpc("ping") })).status).toBe(401);
    const flooding = await call(port, { headers: bearer(revoked.token), body: rpc("initialize") });
    expect(flooding.status).toBe(429);
    expect(Number(flooding.headers["retry-after"])).toBeGreaterThan(0);
    expect((await call(port, { body: rpc("initialize") })).status).toBe(429);
    expect((await call(port, { headers: bearer(token), body: rpc("initialize") })).status).toBe(200);
    expect(getAuthFloodGuard().size).toBe(0);
    const rbac = new RBACManager(dir, "operator-token");
    const ui = authorize("operator-token", rbac);
    expect(ui.status).toBe(0);
  });

  it("answers a locked-out source's request with nothing shaped like a token before reading the setting", async () => {
    const { token } = issuePeerToken("machine", "Office PC", dir);
    const port = await serve(new ServeFloodGuard({ maxFailures: 2 }));
    for (let i = 0; i < 2; i++) expect((await call(port, { body: rpc("ping") })).status).toBe(401);
    writeMcpServeConfig({ ...readMcpServeConfig(dir), enabled: false }, dir);
    expect((await call(port, { body: rpc("ping") })).status).toBe(429);
    expect((await call(port, { headers: bearer("not-a-peer-token"), body: rpc("ping") })).status).toBe(429);
    // A token of the right shape is checked against the setting first, which says serving is off.
    expect((await call(port, { headers: bearer("laxpeer_wrong"), body: rpc("ping") })).status).toBe(503);
    writeMcpServeConfig({ ...readMcpServeConfig(dir), enabled: true }, dir);
    expect((await call(port, { headers: bearer(token), body: rpc("initialize") })).status).toBe(200);
  });

  it("one peer's good token does not wipe the failures another caller at the same address built up", async () => {
    const { token } = issuePeerToken("machine", "Office PC", dir);
    const port = await serve(new ServeFloodGuard({ maxFailures: 3 }));
    const wrong = () => call(port, { headers: bearer("laxpeer_wrong"), body: rpc("ping") });
    expect((await wrong()).status).toBe(401);
    expect((await wrong()).status).toBe(401);
    expect((await call(port, { headers: bearer(token), body: rpc("initialize") })).status).toBe(200);
    expect((await wrong()).status).toBe(401);
    expect((await wrong()).status).toBe(429);
  });

  it("a peer token gets 401 on the UI server", () => {
    const { token } = issuePeerToken("local-app", "Agent hub", dir);
    const rbac = new RBACManager(dir, "operator-token");
    expect(authorize(token, rbac).status).toBe(401);
  });
});

function authorize(token: string, rbac: RBACManager): { status: number } {
  const req = Object.assign(new EventEmitter(), { method: "GET", url: "/api/settings", headers: { authorization: `Bearer ${token}` }, socket: { remoteAddress: "127.0.0.1" } }) as unknown as IncomingMessage;
  let status = 0;
  const res = { writeHead: (s: number) => { status = s; return res; }, end: () => res } as unknown as ServerResponse;
  authorizeRequest("GET", new URL("http://127.0.0.1:7007/api/settings"), req, res, { authToken: "operator-token" } as unknown as LAXConfig, rbac);
  return { status };
}

describe("sessions", () => {
  it.each(SUPPORTED_PROTOCOL_VERSIONS.map((v) => [v]))("initialize on %s issues a session id the next request must carry", async (version) => {
    const { token } = issuePeerToken("machine", "Office PC", dir);
    const port = await serve();
    const session = await openSession(port, token, version);
    expect(session).toMatch(/^[\x21-\x7e]{16,}$/);
    const ok = await call(port, { headers: bearer(token, { "Mcp-Session-Id": session, "MCP-Protocol-Version": version }), body: rpc("ping") });
    expect(JSON.parse(ok.body)).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect((await call(port, { headers: bearer(token, { "Mcp-Session-Id": session }), body: rpc("notifications/initialized", {}, null) })).status).toBe(202);
  });

  it("an unknown session is 404, a missing one 400, a version other than the session's 400", async () => {
    const { token } = issuePeerToken("machine", "Office PC", dir);
    const port = await serve();
    const session = await openSession(port, token);
    expect((await call(port, { headers: bearer(token, { "Mcp-Session-Id": "made-up" }), body: rpc("ping") })).status).toBe(404);
    expect((await call(port, { headers: bearer(token), body: rpc("ping") })).status).toBe(400);
    expect((await call(port, { headers: bearer(token, { "Mcp-Session-Id": session, "MCP-Protocol-Version": "2024-11-05" }), body: rpc("ping") })).status).toBe(400);
  });

  it("a session id with another peer's token is an unknown session", async () => {
    const a = issuePeerToken("machine", "Office PC", dir);
    const b = issuePeerToken("local-app", "Agent hub", dir);
    const port = await serve();
    const session = await openSession(port, a.token);
    expect((await call(port, { headers: bearer(b.token, { "Mcp-Session-Id": session }), body: rpc("tools/list") })).status).toBe(404);
    expect((await call(port, { method: "DELETE", headers: bearer(b.token, { "Mcp-Session-Id": session }) })).status).toBe(404);
    expect((await call(port, { headers: bearer(a.token, { "Mcp-Session-Id": session }), body: rpc("tools/list") })).status).toBe(200);
  });

  it("DELETE ends the session", async () => {
    const { token } = issuePeerToken("machine", "Office PC", dir);
    const port = await serve();
    const session = await openSession(port, token);
    expect((await call(port, { method: "DELETE", headers: bearer(token, { "Mcp-Session-Id": session }) })).status).toBe(200);
    expect((await call(port, { headers: bearer(token, { "Mcp-Session-Id": session }), body: rpc("ping") })).status).toBe(404);
  });

  it("answers a body that is not one JSON-RPC message with JSON-RPC's own error", async () => {
    const { token } = issuePeerToken("machine", "Office PC", dir);
    const port = await serve();
    const parse = await call(port, { headers: bearer(token), body: "{ nope" });
    expect(parse.status).toBe(400);
    expect(JSON.parse(parse.body).error.code).toBe(-32700);
    const batch = await call(port, { headers: bearer(token), body: `[${rpc("initialize")}]` });
    expect(JSON.parse(batch.body).error.code).toBe(-32600);
  });
});

describe("tool calls", () => {
  const callAsk = (port: number, token: string, session: string, meta?: Record<string, unknown>, accept = "application/json, text/event-stream") =>
    call(port, { headers: bearer(token, { "Mcp-Session-Id": session, Accept: accept }), body: rpc("tools/call", { name: "ask", arguments: { message: "hi" }, ...(meta ? { _meta: meta } : {}) }, 9) });

  it("run with the peer whose token made them, and answer as one JSON body", async () => {
    const { token, peer } = issuePeerToken("local-app", "Agent hub", dir);
    const port = await serve();
    const r = await callAsk(port, token, await openSession(port, token));
    expect(r.headers["content-type"]).toMatch(/^application\/json/);
    expect(JSON.parse(r.body)).toEqual({ jsonrpc: "2.0", id: 9, result: { content: [{ type: "text", text: 'ask for Agent hub: {"message":"hi"}' }] } });
    expect(tools.mock.calls[0][0].id).toBe(peer.id);
  });

  it("with a progress token, answer as an event stream: a count while it runs, never text, then the result", async () => {
    const { token } = issuePeerToken("machine", "Office PC", dir);
    tools.mockImplementationOnce(async (_peer, _name, _args, { progress }) => {
      progress?.(1);
      progress?.(2);
      return { content: [{ type: "text", text: "the reply" }] };
    });
    const port = await serve();
    const r = await callAsk(port, token, await openSession(port, token), { progressToken: "p-1" });
    expect(r.headers["content-type"]).toMatch(/^text\/event-stream/);
    const messages = r.body.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
    expect(messages).toEqual([
      { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "p-1", progress: 1 } },
      { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "p-1", progress: 2 } },
      { jsonrpc: "2.0", id: 9, result: { content: [{ type: "text", text: "the reply" }] } },
    ]);
  });

  it("with a progress token from a caller that does not accept an event stream, answer as one JSON body", async () => {
    const { token } = issuePeerToken("machine", "Office PC", dir);
    tools.mockImplementationOnce(async (_peer, _name, _args, { progress }) => {
      progress?.(1);
      return { content: [{ type: "text", text: "the reply" }] };
    });
    const port = await serve();
    const r = await callAsk(port, token, await openSession(port, token), { progressToken: "p-1" }, "application/json");
    expect(r.headers["content-type"]).toMatch(/^application\/json/);
    expect(JSON.parse(r.body)).toEqual({ jsonrpc: "2.0", id: 9, result: { content: [{ type: "text", text: "the reply" }] } });
  });

  it("a tool it does not serve, or arguments that are not an object, never reach the runner", async () => {
    const { token } = issuePeerToken("machine", "Office PC", dir);
    const port = await serve();
    const session = await openSession(port, token);
    for (const params of [{ name: "shell", arguments: {} }, { name: "ask", arguments: ["hi"] }]) {
      const r = await call(port, { headers: bearer(token, { "Mcp-Session-Id": session }), body: rpc("tools/call", params) });
      expect(JSON.parse(r.body).error.code).toBe(-32602);
    }
    expect(tools).not.toHaveBeenCalled();
  });
});

describe("starting at boot", () => {
  it("serves nothing until the user turns it on", async () => {
    expect(await startMcpServing({ refusePorts: [], dataDir: dir, tools })).toBeNull();
    writeMcpServeConfig({ ...readMcpServeConfig(dir), enabled: false, port: 1 }, dir);
    expect(await startMcpServing({ refusePorts: [], dataDir: dir, tools })).toBeNull();
  });

  it("binds the configured port once on, and a port in use leaves serving off without throwing", async () => {
    const port = await serve();
    writeMcpServeConfig({ ...readMcpServeConfig(dir), enabled: true, port }, dir);
    expect(await startMcpServing({ refusePorts: [], dataDir: dir, tools })).toBeNull();
    await listener!.close();
    serving = await startMcpServing({ refusePorts: [], dataDir: dir, tools });
    expect(serving?.loopback.port).toBe(port);
    expect(serving?.homeNetwork).toBeNull();
  });

  it("never takes a port of the app's own, so the UI server still binds after it", async () => {
    const port = await freePort();
    writeMcpServeConfig({ ...readMcpServeConfig(dir), enabled: true, port }, dir);
    expect(await startMcpServing({ refusePorts: [port], dataDir: dir, tools })).toBeNull();
    serving = await startMcpServing({ refusePorts: [], dataDir: dir, tools });
    expect(serving?.loopback.port).toBe(port);
  });
});
