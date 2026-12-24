// The JSON-RPC answers this machine gives as an MCP server, as a pure
// function: version negotiation over every version LAX's own client speaks,
// ping, the fixed tool listing (its fingerprint snapshotted, because a caller
// pins it and reviews any change), and the errors for what it does not serve.
import { describe, expect, it } from "vitest";

import { PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from "../mcp-client/types.js";
import { mcpToolListFingerprint } from "../mcp-client/tool-pin.js";
import { screenRemoteTools } from "../mcp-client/remote-tools.js";
import { handleServeMessage, isRpcMessage, malformedMessageAnswer, negotiateServeVersion, RPC_INVALID_PARAMS, RPC_INVALID_REQUEST, RPC_METHOD_NOT_FOUND, RPC_PARSE_ERROR, SERVED_TOOLS, type RpcSessionState, WATCH_TOOLS } from "./rpc-server.js";

const fresh = (): RpcSessionState => ({ protocolVersion: null });
const ask = (method: string, params: unknown = {}, state = fresh()) => handleServeMessage({ jsonrpc: "2.0", id: 1, method, params }, state).reply;

describe("version negotiation", () => {
  it.each(SUPPORTED_PROTOCOL_VERSIONS.map((v) => [v]))("answers %s with the same version, and settles it on the session", (version) => {
    const state = fresh();
    const reply = ask("initialize", { protocolVersion: version, capabilities: {}, clientInfo: { name: "peer", version: "1" } }, state);
    expect(reply).toMatchObject({ id: 1, result: { protocolVersion: version, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "local-agent-x" } } });
    expect(state.protocolVersion).toBe(version);
  });

  it("answers a version it does not speak, or none, with the newest it does", () => {
    for (const asked of ["1999-01-01", undefined, 42, "2025-11-25; drop"]) expect(negotiateServeVersion(asked)).toBe(PROTOCOL_VERSION);
    expect((ask("initialize", { protocolVersion: "1999-01-01" }) as { result: { protocolVersion: string } }).result.protocolVersion).toBe(PROTOCOL_VERSION);
  });
});

describe("what it answers", () => {
  it("ping with an empty result", () => {
    expect(ask("ping")).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  });

  it("tools/list with the fixed tools", () => {
    const reply = ask("tools/list") as { result: { tools: typeof SERVED_TOOLS } };
    expect(reply.result.tools.map((t) => t.name)).toEqual(["ask", "task_status", "task_stop"]);
    expect(reply.result.tools).toBe(SERVED_TOOLS);
    expect(Object.isFrozen(SERVED_TOOLS)).toBe(true);
  });

  // A caller pins the listing at first connect and holds back a changed tool
  // until its user reviews it. Changing this value is changing what every
  // paired machine and approved app sees: do it on purpose.
  it("lists tools whose fingerprint is stable", () => {
    expect(mcpToolListFingerprint(SERVED_TOOLS)).toMatchInlineSnapshot(`"a6bd9f1af8ae559259d7b4f50c8cceedcb225fcada78f80db9177419d9ba75af"`);
  });

  it("a caller approved only to watch is listed watch alone, with a stable fingerprint of its own", () => {
    const reply = handleServeMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, fresh(), "watch").reply as { result: { tools: typeof WATCH_TOOLS } };
    expect(reply.result.tools).toBe(WATCH_TOOLS);
    expect(reply.result.tools.map((t) => t.name)).toEqual(["watch"]);
    expect(Object.isFrozen(WATCH_TOOLS)).toBe(true);
    expect(mcpToolListFingerprint(WATCH_TOOLS)).toMatchInlineSnapshot(`"d1a8259f6bd3cd2ca00555074d728853f969878d908a73b56e83bda4abe048b5"`);
    expect(screenRemoteTools("peer", WATCH_TOOLS).held).toEqual([]);
  });

  it("a tool of the other access is answered exactly as a made-up name is", () => {
    const callAs = (name: string, access?: "watch") => handleServeMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }, fresh(), access);
    for (const name of ["ask", "task_status", "task_stop"]) {
      expect(callAs(name, "watch"), name).toEqual(callAs("made_up", "watch"));
      expect(callAs(name).call, name).toMatchObject({ name });
    }
    expect(callAs("watch")).toEqual(callAs("made_up"));
    expect(callAs("watch", "watch").call).toMatchObject({ name: "watch", args: {} });
  });

  it("lists tools LAX's own client hands a model whole", () => {
    const screened = screenRemoteTools("peer", SERVED_TOOLS);
    expect(screened.held).toEqual([]);
    expect(screened.offered.map((t) => t.tool.name)).toEqual(["ask", "task_status", "task_stop"]);
  });

  it("an unknown method is JSON-RPC's method-not-found", () => {
    expect(ask("resources/list")).toMatchObject({ id: 1, error: { code: RPC_METHOD_NOT_FOUND } });
    expect(ask("sampling/createMessage")).toMatchObject({ error: { code: RPC_METHOD_NOT_FOUND } });
  });

  it("a call to a tool it does not serve, or with arguments that are not an object, is invalid params", () => {
    expect(ask("tools/call", { name: "shell", arguments: {} })).toMatchObject({ error: { code: RPC_INVALID_PARAMS } });
    expect(ask("tools/call", {})).toMatchObject({ error: { code: RPC_INVALID_PARAMS } });
    expect(ask("tools/call", { name: "ask", arguments: "hi" })).toMatchObject({ error: { code: RPC_INVALID_PARAMS } });
  });

  it("a call to a tool it serves is handed back to run, with the caller's progress token when it sent one", () => {
    const call = (params: unknown) => handleServeMessage({ jsonrpc: "2.0", id: 4, method: "tools/call", params }, fresh());
    expect(call({ name: "ask", arguments: { message: "hi" } })).toEqual({ call: { id: 4, name: "ask", args: { message: "hi" } } });
    expect(call({ name: "task_status" })).toEqual({ call: { id: 4, name: "task_status", args: {} } });
    expect(call({ name: "ask", arguments: {}, _meta: { progressToken: 7 } }).call?.progressToken).toBe(7);
    expect(call({ name: "ask", arguments: {}, _meta: { progressToken: { x: 1 } } }).call).not.toHaveProperty("progressToken");
  });

  it("a notification or a response gets no answer", () => {
    expect(handleServeMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, fresh()).reply).toBeNull();
    expect(handleServeMessage({ jsonrpc: "2.0", id: 7, result: {} }, fresh()).reply).toBeNull();
  });
});

describe("what it reads as a message", () => {
  it("one JSON-RPC 2.0 object only: no batch, no other version, no odd id", () => {
    expect(isRpcMessage({ jsonrpc: "2.0", id: 1, method: "ping" })).toBe(true);
    expect(isRpcMessage([{ jsonrpc: "2.0", id: 1, method: "ping" }])).toBe(false);
    expect(isRpcMessage({ jsonrpc: "1.0", id: 1, method: "ping" })).toBe(false);
    expect(isRpcMessage({ jsonrpc: "2.0", id: { x: 1 }, method: "ping" })).toBe(false);
    expect(isRpcMessage({ jsonrpc: "2.0", id: 1, method: 5 })).toBe(false);
    expect(isRpcMessage(null)).toBe(false);
  });

  it("answers an unparsable body and a wrong shape with JSON-RPC's own codes", () => {
    expect(malformedMessageAnswer(false).reply).toMatchObject({ id: null, error: { code: RPC_PARSE_ERROR } });
    expect(malformedMessageAnswer(true).reply).toMatchObject({ id: null, error: { code: RPC_INVALID_REQUEST } });
  });
});
