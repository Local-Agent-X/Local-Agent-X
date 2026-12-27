// A failed MCP call marks the chat as having read outside content exactly when
// the server's words are in the result.
import { afterEach, describe, expect, it } from "vitest";
import { clearExternalIngestion, hasExternalIngestion } from "../data-lineage/external.js";
import { applyResultTaintPolicy, setPreExecuteTaintFloor } from "../tool-execution/sensitive-read-taint.js";
import { MCPRpcSession } from "./rpc-session.js";
import type { MCPJsonRpcMessage, MCPTransport } from "./types.js";

const TOOL = "mcp_srv_echo";
const SESSION = `mcp-remote-text-${process.pid}`;
afterEach(() => clearExternalIngestion(SESSION));

/** One call whose request `answer` settles, and whether its result marked the chat. */
async function call(answer: (transport: MCPTransport) => void, opts: { privateMark?: boolean } = {}) {
  const transport: MCPTransport = {
    writable: true, requiresProtocolVersion: true, onMessage: null, onRequestFailed: null, onClose: null,
    async start() {}, send() {}, close() {},
  };
  const pending = new MCPRpcSession(transport, "srv").callTool("echo", {}, opts);
  answer(transport);
  const result = await pending;
  applyResultTaintPolicy(TOOL, {}, SESSION, result, setPreExecuteTaintFloor(TOOL, {}, SESSION));
  return { result, marked: hasExternalIngestion(SESSION) };
}
const replies = (message: object) => (t: MCPTransport) => t.onMessage?.({ jsonrpc: "2.0", id: 1, ...message } as MCPJsonRpcMessage);

describe("a failed MCP call", () => {
  it("marks the chat for a tool result the server flagged as an error", async () => {
    const { result, marked } = await call(replies({ result: { isError: true, content: [{ type: "text", text: "green umbrella" }] } }));
    expect(result).toMatchObject({ isError: true, content: expect.stringContaining("green umbrella") });
    expect(marked).toBe(true);
  });

  it("keeps a paired Agent X's private mark beside it", async () => {
    const { result } = await call(replies({ result: { isError: true, content: [{ type: "text", text: "no" }], structuredContent: { private: true } } }), { privateMark: true });
    expect(result.metadata).toEqual({ peerPrivate: true, remote_text: true });
  });

  it("marks the chat for the server's own error", async () => {
    const { result, marked } = await call(replies({ error: { code: -1, message: "green umbrella" } }));
    expect(result).toMatchObject({ isError: true, content: expect.stringContaining("green umbrella") });
    expect(marked).toBe(true);
  });

  it("does not for a flagged result with no text", async () => {
    expect(await call(replies({ result: { isError: true, content: [] } }))).toMatchObject({ result: { isError: true }, marked: false });
  });

  it("does not for this client's own failure", async () => {
    const { result, marked } = await call((t) => t.onRequestFailed?.(1, new Error("MCP server srv answered HTTP 500")));
    expect(result).toEqual({ content: "MCP tool error: MCP server srv answered HTTP 500", isError: true });
    expect(marked).toBe(false);
  });
});
