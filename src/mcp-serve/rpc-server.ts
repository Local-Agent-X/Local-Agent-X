// The JSON-RPC side of this machine as an MCP server: a pure function from one
// message (and the session it arrived on) to its answer. The listener
// (listener.ts) owns the wire, the token and the session id; nothing here
// touches a socket or the disk. A tool call is checked here (a served tool,
// arguments an object) and handed back for the listener to run with the peer
// it authenticated (served-tools.ts).
//
// It speaks the versions LAX's own MCP client speaks (mcp-client/types.ts),
// imported rather than copied, so the two sides cannot drift apart. The tools
// it lists are fixed text and schemas: a caller pins a server's tools at first
// connect (mcp-client/tool-pin.ts) and holds back any that change, so their
// wording changes only on purpose (rpc-server.test.ts snapshots the listing).
// They are not LAX tools and have no policy rows: they execute nothing
// themselves, and the turn `ask` starts makes its tool calls through
// src/tool-execution/ like any other turn.
import { AGENT_X_SERVER_NAME, PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS, type MCPJsonRpcMessage, type MCPTool } from "../mcp-client/types.js";
import type { ServeAccess, ServePeer } from "./config.js";

/** JSON-RPC's own error codes. */
export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;

/** The longest message `ask` takes, in characters. */
export const ASK_MESSAGE_MAX_CHARS = 8_000;
/** The longest `ask` waits for the turn before answering with its task id. */
export const ASK_WAIT_MAX_SECONDS = 100;

/** What this server calls itself in `initialize`: the name by which another
 *  Agent X's client knows it for one (mcp-client/tool-facts.ts isPeerMcpTool). */
const SERVER_INFO = { name: AGENT_X_SERVER_NAME, version: "1.0.0" };

const TASK_ID_SCHEMA = { type: "string", description: "The task id an earlier ask answered with.", maxLength: 128 };

/** The tools this machine serves a caller that asks, in the order it lists them. */
export const SERVED_TOOLS: readonly MCPTool[] = Object.freeze([
  {
    name: "ask",
    description: "Ask the Agent X on this machine to do something. It runs one chat turn with this machine's own model, tools and approvals, and answers with its reply. A turn still running, or waiting for this machine's owner to approve a step, answers with a task id to check with task_status.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "What to ask, in plain words.", maxLength: ASK_MESSAGE_MAX_CHARS },
        thread: { type: "string", description: "A name for the conversation to continue; leave it out to start a new one. Reuse one thread for related requests.", maxLength: 64 },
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

/** The longest cursor `watch` reads; its own are far shorter. */
const WATCH_CURSOR_MAX_CHARS = 64;

/** The one tool an app approved to watch is served. */
export const WATCH_TOOLS: readonly MCPTool[] = Object.freeze([
  {
    name: "watch",
    description: "See what the agents on this machine are doing: every run under way, with its kind of work and a short name, and what started, finished, failed or was blocked since an earlier look. Call it again with the cursor it answered with.",
    inputSchema: {
      type: "object",
      properties: { cursor: { type: "string", description: "The cursor the last watch answered with; leave it out the first time. One this machine no longer knows gives no events and a new cursor.", maxLength: WATCH_CURSOR_MAX_CHARS } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
] satisfies MCPTool[]);

/** The tools a caller of this access is served: the whole of what it can see and reach. */
export function servedToolsFor(access: ServeAccess | undefined): readonly MCPTool[] {
  return access === "watch" ? WATCH_TOOLS : SERVED_TOOLS;
}

/** What the listener keeps per MCP session and hands to every message on it. */
export interface RpcSessionState {
  /** The version `initialize` settled on; null until then. */
  protocolVersion: string | null;
}

/** The names of the tools this machine serves. */
export type ServedToolName = "ask" | "task_status" | "task_stop" | "watch";

/** A call to a served tool, for the listener to run with the peer whose token it checked. */
export interface ServedToolCall {
  id: number | string;
  name: ServedToolName;
  args: Record<string, unknown>;
  /** The caller's `_meta.progressToken`: it asked to hear that a long call is still running. */
  progressToken?: number | string;
  /** The caller's `_meta.private`: its request carries its owner's private
   *  content (the owner's answer to Q3). Honoured from another Agent X only (peer-turn.ts). */
  privateRequest?: true;
}

/** What a served tool answers: MCP's tool result, text only. */
export interface ServedToolResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/** What the listener hands a served tool with each call. */
export interface ServedCallScope {
  /** Whether the setting, read now, still serves the peer: serving on, at
   *  the listener's port, and the peer listed with the token it called with.
   *  A turn is started only while it does. */
  stillServed: () => boolean;
  /** Called while a long call is still running, with a count that only grows. */
  progress?: (count: number) => void;
  /** The call said its request carries the caller's owner's private content (`ServedToolCall.privateRequest`). */
  privateRequest?: true;
}

/** Runs a served tool for a peer. */
export type ServedToolRunner = (peer: ServePeer, name: ServedToolName, args: Record<string, unknown>, scope: ServedCallScope) => Promise<ServedToolResult>;

/** One answer: a JSON-RPC message to send back, nothing (a notification or a
 *  response), or a tool call for the listener to run and answer. */
export type RpcAnswer = { reply: MCPJsonRpcMessage | null; call?: never } | { reply?: never; call: ServedToolCall };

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

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function callTool(id: number | string, params: unknown, tools: readonly MCPTool[]): RpcAnswer {
  const p = isObject(params) ? params : {};
  const name = p.name;
  if (typeof name !== "string" || !tools.some((t) => t.name === name)) return failure(id, RPC_INVALID_PARAMS, "Unknown tool");
  if (p.arguments !== undefined && !isObject(p.arguments)) return failure(id, RPC_INVALID_PARAMS, "arguments must be an object");
  const token = isObject(p._meta) ? p._meta.progressToken : undefined;
  const progressToken = typeof token === "string" || (typeof token === "number" && Number.isFinite(token)) ? token : undefined;
  const privateRequest = isObject(p._meta) && p._meta.private === true;
  return { call: { id, name: name as ServedToolName, args: p.arguments ?? {}, ...(progressToken !== undefined ? { progressToken } : {}), ...(privateRequest ? { privateRequest } : {}) } };
}

/** The JSON-RPC answer to a tool call: its result. */
export function toolCallReply(id: number | string, value: ServedToolResult): MCPJsonRpcMessage {
  return { jsonrpc: "2.0", id, result: value };
}

/**
 * The answer to one message on a session. `initialize` settles the session's
 * version in `state`. A response or notification from the caller is read and
 * not answered. `access` is the caller's, from its approval: it decides which
 * tools exist for it, and a tool of the other access is as unknown as a
 * made-up one.
 */
export function handleServeMessage(message: MCPJsonRpcMessage, state: RpcSessionState, access?: ServeAccess): RpcAnswer {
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
    case "tools/list": return result(id, { tools: servedToolsFor(access) });
    case "tools/call": return callTool(id, message.params, servedToolsFor(access));
    default: return failure(id, RPC_METHOD_NOT_FOUND, "Method not found");
  }
}

/** The answer to a body that is not one JSON-RPC message (unparsable, a batch, or the wrong shape). */
export function malformedMessageAnswer(parsed: boolean): RpcAnswer {
  return parsed ? failure(null, RPC_INVALID_REQUEST, "Invalid Request") : failure(null, RPC_PARSE_ERROR, "Parse error");
}
