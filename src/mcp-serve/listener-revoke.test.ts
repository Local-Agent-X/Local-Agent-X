// A peer revoked, or serving turned off, while its `ask` is on the way: over
// the real listener, with the real served tools and `askPeer` (only the chat
// turn itself is replaced). A request admitted before the revoke whose body
// arrives after it, and one the revoke lands on between its body and its
// turn, never start a turn, count nothing against the day and leave no
// refusal count behind for the revoked peer.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { request } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerEvent } from "../types.js";

vi.mock("../routes/chat/run-chat-turn.js", () => ({ runChatTurn: vi.fn() }));

import { runChatTurn } from "../routes/chat/run-chat-turn.js";
import { PROTOCOL_VERSION } from "../mcp-client/types.js";
import { _resetPeerActivityForTest, _setPeerActivityForTest, peerActivity, peerRefusals } from "./activity.js";
import { readMcpServeConfig, writeMcpServeConfig } from "./config.js";
import { type McpServeListener, startMcpServeListener } from "./listener.js";
import { issuePeerToken, revokePeer } from "./peer-auth.js";
import { servedTools } from "./served-tools.js";

interface Reply { status: number; body: string }

let dir: string;
let listener: McpServeListener | null = null;
/** Runs when the served tools ask for the server's context: after the body was read, before the turn starts. */
let beforeTurn: () => void = () => {};

const ctx = () => ({
  sessionStore: { list: () => [], load: () => null },
  flushSession: async () => {},
  getOrCreateSession: () => undefined,
  saveSession: async () => {},
  broadcastAll: () => {},
}) as never;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-mcp-serve-revoke-"));
  _setPeerActivityForTest({ dir: join(dir, "activity") });
  beforeTurn = () => {};
  vi.mocked(runChatTurn).mockReset();
  vi.mocked(runChatTurn).mockImplementation(async (args) => { args.sseSink?.({ type: "stream", delta: "Done." } as ServerEvent); });
});
afterEach(async () => {
  await listener?.close();
  listener = null;
  _resetPeerActivityForTest();
  rmSync(dir, { recursive: true, force: true });
});

async function serve(): Promise<number> {
  listener = await startMcpServeListener({ port: 0, dataDir: dir, tools: servedTools(() => { beforeTurn(); return ctx(); }) });
  writeMcpServeConfig({ ...readMcpServeConfig(dir), enabled: true, port: listener.port }, dir);
  return listener.port;
}

const rpc = (method: string, params: unknown, id = 1) => JSON.stringify({ jsonrpc: "2.0", id, method, params });

/** A request whose body is sent in two parts: the second only when `rest` is called. */
function slowCall(port: number, headers: Record<string, string>, body: string): { rest: () => void; reply: Promise<Reply> } {
  const cut = Math.floor(body.length / 2);
  let send: () => void = () => {};
  const reply = new Promise<Reply>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method: "POST", path: "/mcp", headers: { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)), ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf-8") }));
    });
    req.on("error", reject);
    req.write(body.slice(0, cut));
    send = () => req.end(body.slice(cut));
  });
  return { rest: () => send(), reply };
}

function call(port: number, headers: Record<string, string>, body: string): Promise<Reply> {
  const c = slowCall(port, headers, body);
  c.rest();
  return c.reply;
}

async function openSession(port: number, token: string): Promise<string> {
  const r = await new Promise<string>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method: "POST", path: "/mcp", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.headers["mcp-session-id"] as string));
    });
    req.on("error", reject);
    req.end(rpc("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "t", version: "1" } }));
  });
  expect(r).toBeTruthy();
  return r;
}

const askBody = (message = "Send the weekly report") => rpc("tools/call", { name: "ask", arguments: { message, thread: "weekly", wait_seconds: 5 } }, 7);
const headersFor = (token: string, session: string) => ({ Authorization: `Bearer ${token}`, "Mcp-Session-Id": session, Accept: "application/json" });
/** Long enough for the listener to have admitted the request on its headers. */
const admitted = () => new Promise((r) => setTimeout(r, 150));

describe("an ask on the way when this machine stops serving its peer", () => {
  it("served throughout: the slow body still runs its turn (the control)", async () => {
    const { token, peer } = issuePeerToken("machine", "Office PC", dir);
    const port = await serve();
    const slow = slowCall(port, headersFor(token, await openSession(port, token)), askBody());
    await admitted();
    slow.rest();
    const r = await slow.reply;
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).result.structuredContent).toMatchObject({ status: "done" });
    expect(runChatTurn).toHaveBeenCalledTimes(1);
    expect(peerActivity().filter((row) => row.peerId === peer.id).map((row) => row.event)).toEqual(["started", "ended"]);
  });

  it("revoked while its body arrived: 401, no turn, nothing counted", async () => {
    const { token, peer } = issuePeerToken("machine", "Office PC", dir);
    const port = await serve();
    const slow = slowCall(port, headersFor(token, await openSession(port, token)), askBody());
    await admitted();
    expect(revokePeer(peer.id, dir)).toBe(true);
    slow.rest();
    expect((await slow.reply).status).toBe(401);
    expect(runChatTurn).not.toHaveBeenCalled();
    expect(peerActivity()).toEqual([]);
    expect(peerRefusals(peer)).toEqual({});
  });

  it("serving turned off while its body arrived: 503, no turn, nothing counted", async () => {
    const { token, peer } = issuePeerToken("local-app", "Staff Hub", dir);
    const port = await serve();
    const slow = slowCall(port, headersFor(token, await openSession(port, token)), askBody());
    await admitted();
    writeMcpServeConfig({ ...readMcpServeConfig(dir), enabled: false }, dir);
    slow.rest();
    expect((await slow.reply).status).toBe(503);
    expect(runChatTurn).not.toHaveBeenCalled();
    expect(peerActivity()).toEqual([]);
    expect(peerRefusals(peer)).toEqual({});
  });

  it("revoked after its body was read, before its turn opened: refused, no turn, nothing counted", async () => {
    const { token, peer } = issuePeerToken("machine", "Office PC", dir);
    const port = await serve();
    const session = await openSession(port, token);
    beforeTurn = () => { revokePeer(peer.id, dir); };
    const r = await call(port, headersFor(token, session), askBody());
    expect(r.status).toBe(200);
    const result = JSON.parse(r.body).result;
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ status: "refused", code: "not_served" });
    expect(runChatTurn).not.toHaveBeenCalled();
    expect(peerActivity()).toEqual([]);
    expect(peerRefusals(peer)).toEqual({});
    // And the next request is not admitted at all.
    beforeTurn = () => {};
    expect((await call(port, headersFor(token, session), askBody())).status).toBe(401);
  });

  it("serving moved to another port before its turn opened: refused, no turn", async () => {
    const { token } = issuePeerToken("machine", "Office PC", dir);
    const port = await serve();
    const session = await openSession(port, token);
    beforeTurn = () => { writeMcpServeConfig({ ...readMcpServeConfig(dir), port: port === 65535 ? port - 1 : port + 1 }, dir); };
    const result = JSON.parse((await call(port, headersFor(token, session), askBody())).body).result;
    expect(result.structuredContent).toMatchObject({ status: "refused", code: "not_served" });
    expect(runChatTurn).not.toHaveBeenCalled();
    expect(peerActivity()).toEqual([]);
  });
});
