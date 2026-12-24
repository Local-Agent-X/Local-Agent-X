// An app approved only to watch, over the real listener and the real served
// tools: it asks, the owner approves, and its token lists and answers `watch`
// and nothing else, within its own rate, until it is revoked. An app approved
// to ask never sees `watch`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../routes/chat/run-chat-turn.js", () => ({ runChatTurn: vi.fn() }));

import { runChatTurn } from "../routes/chat/run-chat-turn.js";
import { PROTOCOL_VERSION } from "../mcp-client/types.js";
import { OP_TYPE } from "../ops/op-types.js";
import { _resetPeerActivityForTest, _setPeerActivityForTest, peerActivity, peerRefusals } from "./activity.js";
import { localAppRequests } from "./app-requests.js";
import { readMcpServeConfig, writeMcpServeConfig } from "./config.js";
import { type McpServeListener, startMcpServeListener } from "./listener.js";
import { issuePeerToken, revokePeer } from "./peer-auth.js";
import { servedTools } from "./served-tools.js";
import { closeWatchFeed } from "./watch-switch.js";
import { moveOp, putOp } from "./watch-op.test-helper.js";
import { WATCH_CALLS_PER_MINUTE } from "./watch-tool.js";

let dir: string;
let listener: McpServeListener;
const ctx = () => ({ sessionStore: { list: () => [], load: () => null } }) as never;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "lax-watch-tool-"));
  _setPeerActivityForTest({ dir: join(dir, "activity") });
  listener = await startMcpServeListener({ port: 0, dataDir: dir, tools: servedTools(ctx) });
  writeMcpServeConfig({ ...readMcpServeConfig(dir), enabled: true, port: listener.port }, dir);
});
afterEach(async () => {
  closeWatchFeed();
  localAppRequests().clear();
  await listener.close();
  _resetPeerActivityForTest();
  rmSync(dir, { recursive: true, force: true });
});

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`http://127.0.0.1:${listener.port}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

interface RpcReply { result?: { tools?: Array<{ name: string }>; structuredContent?: Record<string, unknown>; content?: Array<{ text: string }>; isError?: boolean }; error?: unknown }

/** A caller with a session of its own: `rpc` sends one message, `tool` calls one served tool. */
async function caller(token: string) {
  const auth = { Authorization: `Bearer ${token}` };
  const hello = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "city", version: "1" } } }, auth);
  const session = { ...auth, "Mcp-Session-Id": hello.headers.get("mcp-session-id")! };
  const send = (method: string, params: unknown) => post("/mcp", { jsonrpc: "2.0", id: 2, method, params }, session);
  const rpc = async (method: string, params: unknown = {}) => await (await send(method, params)).json() as RpcReply;
  return { send, rpc, tool: (name: string, args: unknown = {}) => rpc("tools/call", { name, arguments: args }) };
}

describe("an app approved only to watch", () => {
  it("is let in by the owner's Approve, then lists and answers watch alone", async () => {
    const { request, claim } = await (await post("/connect", { name: "Agent City", access: "watch" })).json() as Record<string, string>;
    expect(localAppRequests().approve(request, "Agent City")).toBe("approved");
    const { token } = await (await post("/connect/claim", { request, claim })).json() as { token: string };
    expect(readMcpServeConfig(dir).peers).toEqual([expect.objectContaining({ kind: "local-app", name: "Agent City", access: "watch" })]);

    const app = await caller(token);
    expect((await app.rpc("tools/list")).result!.tools!.map((t) => t.name)).toEqual(["watch"]);
    const op = putOp(OP_TYPE.mailWatch);
    const seen = await app.tool("watch");
    expect(seen.result!.isError).toBeUndefined();
    expect(seen.result!.structuredContent).toEqual({ cursor: expect.any(String), running: [{ id: expect.any(String), kind: "general", name: "Checking mail", startedAt: op.startedAt }], events: [] });
    expect(JSON.parse(seen.result!.content![0].text)).toEqual(seen.result!.structuredContent);
    moveOp(op, "succeeded");
    const next = await app.tool("watch", { cursor: seen.result!.structuredContent!.cursor });
    expect(next.result!.structuredContent!.events).toEqual([expect.objectContaining({ type: "finished", name: "Checking mail" })]);

    const madeUp = await app.tool("no_such_tool");
    for (const name of ["ask", "task_status", "task_stop"]) expect(await app.tool(name, { message: "hi", task: "ptask_1" }), name).toEqual(madeUp);
    expect(runChatTurn).not.toHaveBeenCalled();
    expect(peerActivity()).toEqual([]);
  });

  it("is refused past its rate, counted as any refusal is, and a cursor that is no text is a bad request", async () => {
    const { token, peer } = issuePeerToken("local-app", "Agent City", dir, "watch");
    const app = await caller(token);
    expect((await app.tool("watch", { cursor: 5 })).result!.structuredContent).toMatchObject({ status: "refused", code: "bad_request" });
    for (let i = 1; i < WATCH_CALLS_PER_MINUTE; i++) expect((await app.tool("watch")).result!.isError).toBeUndefined();
    const refused = await app.tool("watch");
    expect(refused.result).toMatchObject({ isError: true, structuredContent: { status: "refused", code: "rate_limited" } });
    expect(peerRefusals(peer)).toEqual({ bad_request: 1, rate_limited: 1 });
  });

  it("revoked, its next call is refused", async () => {
    const { token, peer } = issuePeerToken("local-app", "Agent City", dir, "watch");
    const app = await caller(token);
    expect((await app.send("tools/call", { name: "watch", arguments: {} })).status).toBe(200);
    revokePeer(peer.id, dir);
    expect((await app.send("tools/call", { name: "watch", arguments: {} })).status).toBe(401);
  });
});

it("an app approved to ask, and a paired machine, never see watch or reach it", async () => {
  for (const kind of ["local-app", "machine"] as const) {
    const app = await caller(issuePeerToken(kind, `Asks ${kind}`, dir).token);
    expect((await app.rpc("tools/list")).result!.tools!.map((t) => t.name)).toEqual(["ask", "task_status", "task_stop"]);
    expect(await app.tool("watch")).toEqual(await app.tool("no_such_tool"));
  }
});
