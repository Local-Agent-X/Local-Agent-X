// The JSON-RPC side of this machine as an MCP server: a pure function from one
// message (and the session it arrived on) to its answer. The listener
// (listener.ts) owns the wire, the token and the session id; nothing here
// touches a socket or the disk.
//
// It speaks the versions LAX's own MCP client speaks (mcp-client/types.ts),
// imported rather than copied, so the two sides cannot drift apart. The tools
// it lists are fixed text and schemas: a caller pins a server's tools at first
// connect (mcp-client/tool-pin.ts) and holds back any that change, so their
// wording changes only on purpose (rpc-server.test.ts snapshots the listing).
// They are not LAX tools and have no policy rows: they execute nothing
// themselves, and the turn `ask` starts makes its tool calls through
// src/tool-execution/ like any other turn.
import { PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS, type MCPJsonRpcMessage, type MCPTool } from "../mcp-client/types.js";

/** JSON-RPC's own error codes. */
export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;

/** The longest message `ask` takes, in characters. */
export const ASK_MESSAGE_MAX_CHARS = 8_000;
/** The longest `ask` waits for the turn before answering with its task id. */
export const ASK_WAIT_MAX_SECONDS = 100;

/** What this server calls itself in `initialize`. */
const SERVER_INFO = { name: "local-agent-x", version: "1.0.0" };

const TASK_ID_SCHEMA = { type: "string", description: "The task id an earlier ask answered with.", maxLength: 128 };

/** The tools this machine serves, in the order it lists them. */
export const SERVED_TOOLS: readonly MCPTool[] = Object.freeze([
  {
    name: "ask",
    description: "Ask the Agent X on this machine to do something. It runs one chat turn with this machine's own model, tools and approvals, and answers with its reply. A turn still running, or waiting for this machine's owner to approve a step, answers with a task id to check with task_status.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "What to ask, in plain words.", maxLength: ASK_MESSAGE_MAX_CHARS },
        thread: { type: "string", description: "A name for the conversation to continue; leave it out to start a new one.", maxLength: 64 },
        wait_seconds: { type: "integer", description: "How long to wait for the reply before answering with a task id.", minimum: 0, maximum: ASK_WAIT_MAX_SECONDS },
      },
      required: ["message"],
      additionalProperties: false,
    },
  },
  {
    name: "task_status",
    description: "Check a task an earlier ask started: running, waiting for this machine's owner, done with its reply, or failed.",
    inputSchema: { type: "object", properties: { task: TASK_ID_SCHEMA }, required: ["task"], additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "task_stop",
    description: "Stop a task an earlier ask started.",
    inputSchema: { type: "object", properties: { task: TASK_ID_SCHEMA }, required: ["task"], additionalProperties: false },
    annotations: { destructiveHint: false, idempotentHint: true },
  },
] satisfies MCPTool[]);

/** What the listener keeps per MCP session and hands to every message on it. */
export interface RpcSessionState {
  /** The version `initialize` settled on; null until then. */
  protocolVersion: string | null;
}

/** One answer: a JSON-RPC message to send back, or nothing (a notification or a response). */
export type RpcAnswer = { reply: MCPJsonRpcMessage } | { reply: null };

/**
 * The version to answer `initialize` with: the one asked for when this
 * server speaks it, otherwise the newest it speaks (the protocol's rule; a
 * client that does not speak that one disconnects).
 */
export function negotiateServeVersion(requested: unknown): string {
  return typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSION;
}

const result = (id: number | string, value: unknown): RpcAnswer => ({ reply: { jsonrpc: "2.0", id, result: value } });
const failure = (id: number | string | null, code: number, message: string): RpcAnswer =>
  ({ reply: { jsonrpc: "2.0", id, error: { code, message } } });

/** Whether `message` is a JSON-RPC request or notification this server can read at all. */
export function isRpcMessage(message: unknown): message is MCPJsonRpcMessage {
  if (!message || typeof message !== "object" || Array.isArray(message)) return false;
  const m = message as Record<string, unknown>;
  if (m.jsonrpc !== "2.0") return false;
  if (m.id !== undefined && typeof m.id !== "string" && typeof m.id !== "number") return false;
  return m.method === undefined || typeof m.method === "string";
}

function callTool(id: number | string, params: unknown): RpcAnswer {
  const name = params && typeof params === "object" ? (params as { name?: unknown }).name : undefined;
  if (typeof name !== "string" || !SERVED_TOOLS.some((t) => t.name === name)) return failure(id, RPC_INVALID_PARAMS, "Unknown tool");
  return result(id, { content: [{ type: "text", text: "This machine does not run this tool yet." }], isError: true });
}

/**
 * The answer to one message on a session. `initialize` settles the session's
 * version in `state`. A response or notification from the caller is read and
 * not answered.
 */
export function handleServeMessage(message: MCPJsonRpcMessage, state: RpcSessionState): RpcAnswer {
  if (typeof message.method !== "string") return { reply: null };
  const id = message.id;
  if (id === undefined || id === null) return { reply: null };
  switch (message.method) {
    case "initialize": {
      const version = negotiateServeVersion((message.params as { protocolVersion?: unknown } | undefined)?.protocolVersion);
      state.protocolVersion = version;
      return result(id, { protocolVersion: version, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO });
    }
    case "ping": return result(id, {});
    case "tools/list": return result(id, { tools: SERVED_TOOLS });
    case "tools/call": return callTool(id, message.params);
    default: return failure(id, RPC_METHOD_NOT_FOUND, "Method not found");
  }
}

/** The answer to a body that is not one JSON-RPC message (unparsable, a batch, or the wrong shape). */
export function malformedMessageAnswer(parsed: boolean): RpcAnswer {
  return parsed ? failure(null, RPC_INVALID_REQUEST, "Invalid Request") : failure(null, RPC_PARSE_ERROR, "Parse error");
}
