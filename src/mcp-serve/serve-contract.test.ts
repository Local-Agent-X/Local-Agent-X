// CONTRACT: the serve listener speaks MCP as LAX's own client hears it. Machine
// A reaches machine B with exactly this client (MCPRpcSession over
// MCPHttpTransport, through canonicalFetch), so a listener this client cannot
// initialize, list or call is a listener no paired machine can use.
//
// And the other side of the same port: while serving is on, no agent path on
// this machine reaches it (http_request, the shell, an MCP entry of its own),
// so the agent cannot start turns as a peer of itself.
//
// This process plays both machines. Machine B (the server) keeps its setting
// in `serverDir`; machine A (the client) has a data dir of its own and serves
// nothing, so for the client side the port B's listener holds is not one of
// A's: that part forgets the bound-port reservation, which belongs to B.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MCPConnection } from "../mcp-client/connection.js";
import { MCPHttpTransport } from "../mcp-client/http-transport.js";
import { setSecretDestinationCheck, setSecretLookup } from "../mcp-client/placeholders.js";
import { MCPRpcSession } from "../mcp-client/rpc-session.js";
import { mcpToolListFingerprint } from "../mcp-client/tool-pin.js";
import { loopbackServiceReachable, shellLoopbackReachable } from "../security/layer/loopback-grant.js";
import { removeMcpServeBoundPort } from "../security/layer/mcp-serve-port.js";
import { evaluateWebFetch } from "../security/layer/network-policy.js";
import { liveLocalServicePorts, reservedLoopbackPorts } from "../security/layer/security-config.js";
import { readMcpServeConfig, writeMcpServeConfig } from "./config.js";
import { type McpServeListener, startMcpServeListener } from "./listener.js";
import { issuePeerToken } from "./peer-auth.js";
import { SERVED_TOOLS } from "./rpc-server.js";
import { askToolResult } from "./served-tools.js";

let serverDir: string;
let clientDir: string;
let listener: McpServeListener;
let token: string;
const prevDataDir = process.env.LAX_DATA_DIR;

beforeEach(async () => {
  serverDir = mkdtempSync(join(tmpdir(), "lax-mcp-serve-contract-b-"));
  clientDir = mkdtempSync(join(tmpdir(), "lax-mcp-serve-contract-a-"));
  token = issuePeerToken("machine", "Office PC", serverDir).token;
  setSecretLookup((name) => (name === "LAX_PEER_OFFICE" ? token : undefined));
  setSecretDestinationCheck(() => true);
  listener = await startMcpServeListener({
    port: 0, dataDir: serverDir,
    tools: async () => askToolResult({ status: "done", task: "ptask_1", thread: "t-1", reply: "Hello from the office." }),
  });
  writeMcpServeConfig({ ...readMcpServeConfig(serverDir), enabled: true, port: listener.port }, serverDir);
});

afterEach(async () => {
  await listener.close();
  setSecretLookup(null);
  setSecretDestinationCheck(null);
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(serverDir, { recursive: true, force: true });
  rmSync(clientDir, { recursive: true, force: true });
});

const url = () => `http://127.0.0.1:${listener.port}/mcp`;
const headers = { Authorization: "Bearer ${secret:LAX_PEER_OFFICE}" };
const selfEntry = () => ({ url: url(), transport: "streamable-http" as const, origin: "operator" as const, headers });

describe("LAX's own MCP client against the serve listener", () => {
  beforeEach(() => {
    process.env.LAX_DATA_DIR = clientDir;
    removeMcpServeBoundPort(listener.port);
  });

  it("initializes, lists the served tools unchanged, pings and calls one", async () => {
    const transport = new MCPHttpTransport({ serverName: "office", url: url(), headers, origin: "operator" });
    const session = new MCPRpcSession(transport, "office");
    await transport.start();
    const tools = await session.initialize();
    expect(tools.map((t) => t.name)).toEqual(["ask", "task_status", "task_stop"]);
    expect(mcpToolListFingerprint(tools)).toBe(mcpToolListFingerprint(SERVED_TOOLS));
    await expect(session.request("ping", {})).resolves.toEqual({});
    const r = await session.callTool("ask", { message: "hello" });
    expect(r.isError).toBe(false);
    expect(r.content).toMatch(/EXTERNAL_UNTRUSTED_CONTENT/);
    expect(r.content).toContain("status: done\nthread: t-1\n\nHello from the office.");
    transport.close();
  });

  it("is refused without the peer's token", async () => {
    const transport = new MCPHttpTransport({ serverName: "office", url: url(), origin: "operator" });
    const session = new MCPRpcSession(transport, "office");
    await transport.start();
    await expect(session.initialize()).rejects.toThrow();
    transport.close();
  });
});

describe("while serving is on, no agent path on this machine reaches the serve port", () => {
  beforeEach(() => { process.env.LAX_DATA_DIR = serverDir; });

  it("is a reserved loopback port, withheld from every live union", () => {
    const port = String(listener.port);
    expect(reservedLoopbackPorts().has(port)).toBe(true);
    expect(liveLocalServicePorts(new Set([port])).has(port)).toBe(false);
  });

  it("http_request refuses it, even registered as a local service", () => {
    const port = String(listener.port);
    expect(evaluateWebFetch(new Set(), false, "7007", `${url()}`, "permissive", new Set([port]), new Set()).allowed).toBe(false);
  });

  it("the shell refuses it", () => {
    const port = String(listener.port);
    expect(shellLoopbackReachable(port)).toBe(false);
    expect(loopbackServiceReachable(port, new Set([port]))).toBe(false);
  });

  it("an MCP entry the user added for it does not connect", async () => {
    const conn = new MCPConnection("self", selfEntry(), [], false, selfEntry(), serverDir);
    await conn.connect().catch(() => undefined);
    expect(conn.connected).toBe(false);
    conn.disconnect();
  });

  it("stays withheld while the socket is bound, after the setting turned serving off or moved it", () => {
    const port = String(listener.port);
    writeMcpServeConfig({ ...readMcpServeConfig(serverDir), enabled: false }, serverDir);
    expect(reservedLoopbackPorts().has(port)).toBe(true);
    writeMcpServeConfig({ ...readMcpServeConfig(serverDir), enabled: true, port: 7017 }, serverDir);
    expect(reservedLoopbackPorts().has(port)).toBe(true);
    expect(evaluateWebFetch(new Set(), false, "7007", `${url()}`, "permissive", new Set([port]), new Set()).allowed).toBe(false);
  });

  // The control: the refusals above are the reservation, not loopback in general.
  it("is reachable the ordinary way again once serving is off and the socket closed", async () => {
    const port = String(listener.port);
    writeMcpServeConfig({ ...readMcpServeConfig(serverDir), enabled: false }, serverDir);
    await listener.close();
    expect(reservedLoopbackPorts().has(port)).toBe(false);
    expect(evaluateWebFetch(new Set(), false, "7007", `${url()}`, "permissive", new Set([port]), new Set()).allowed).toBe(true);
    expect(loopbackServiceReachable(port, new Set([port]))).toBe(true);
    let hits = 0;
    const stand = createServer((_req, res) => { hits++; res.writeHead(404); res.end(); });
    await new Promise<void>((resolve) => stand.listen(Number(port), "127.0.0.1", resolve));
    try {
      const conn = new MCPConnection("self", selfEntry(), [], false, selfEntry(), serverDir);
      await conn.connect().catch(() => undefined);
      expect(hits).toBeGreaterThan(0);
      conn.disconnect();
    } finally {
      await new Promise<void>((resolve) => { stand.close(() => resolve()); stand.closeAllConnections(); });
    }
  });
});
