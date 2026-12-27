import { createLogger } from "../logger.js";
import { wrapExternalContent } from "../sanitize.js";
import type { ToolResult } from "../types.js";
import {
  AGENT_X_SERVER_NAME,
  type MCPJsonRpcMessage,
  type MCPTool,
  type MCPTransport,
  type PendingRequest,
  PROTOCOL_VERSION,
  REQUEST_TIMEOUT_MS,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "./types.js";

const logger = createLogger("mcp-client");

/** JSON-RPC's "Method not found". */
const METHOD_NOT_FOUND = -32601;

/**
 * A JSON-RPC error the server sent: its message is the server's own text, as
 * untrusted as its output (masked by a transport that relays it, not yet
 * wrapped). Whoever shows it keeps it apart from this client's own words.
 */
export class MCPServerError extends Error {}

/**
 * This client could not reach the server, and says so in its own words but for
 * the names the server's certificate gives, which are the server's text.
 */
export class MCPCertificateMismatch extends Error {}

/** The version a server's `initialize` answer names, when this client speaks it; otherwise null. */
export function negotiatedProtocolVersion(answered: unknown): string | null {
  return typeof answered === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(answered) ? answered : null;
}

/** A version's shape. The server writes the field, so anything else in it is never quoted. */
const PROTOCOL_VERSION_SHAPE = /^\d{4}-\d{2}-\d{2}$/;

/** The version a server answered, as an error or a log line names it: its text only when it has a version's shape. */
function answeredVersionText(answered: unknown): string {
  if (answered === undefined || answered === null) return "no protocol version";
  return typeof answered === "string" && PROTOCOL_VERSION_SHAPE.test(answered) ? `protocol version ${answered}` : "an unrecognized protocol version";
}

export interface MCPRpcSessionHooks {
  /** A message from the server with a method and no id. */
  onNotification?: (method: string, params: unknown) => void;
  /** The transport closed; every pending request has already been rejected. */
  onClose?: (error: Error) => void;
}

/**
 * The JSON-RPC client side of one MCP server: request ids, the pending map
 * and its timeouts, the initialize handshake, tool discovery, and tool-call
 * result shaping. It runs over any MCPTransport.
 */
export class MCPRpcSession {
  private messageId = 0;
  private pending = new Map<number, PendingRequest>();
  /** A pending request's progress token, and what a progress notification for it does: gives it more time. */
  private progress = new Map<string, () => void>();
  // Rejects when the transport closes. The handshake races it, so a pipe
  // that fails before or between the handshake's requests still fails it.
  private readonly closed: Promise<never>;
  private rejectClosed!: (error: Error) => void;
  private agentX = false;

  /** The server answered `initialize` as another Agent X (AGENT_X_SERVER_NAME). */
  get answeredAsAgentX(): boolean { return this.agentX; }

  constructor(private readonly transport: MCPTransport, private readonly serverName: string, private readonly hooks: MCPRpcSessionHooks = {}) {
    this.closed = new Promise<never>((_resolve, reject) => { this.rejectClosed = reject; });
    this.closed.catch(() => { /* observed by the handshake race only */ });
    transport.onMessage = (message) => this.receive(message);
    transport.onRequestFailed = (id, error) => this.settle(id, { error });
    transport.onClose = (error) => {
      this.rejectClosed(error);
      this.rejectPending(error);
      this.hooks.onClose?.(error);
    };
  }

  /**
   * The MCP handshake, then tool discovery. Resolves with the server's tools.
   * The server answers `initialize` with the version it will speak, and the
   * transport is told the one agreed before anything else is sent. One this
   * client does not speak, or none, fails the handshake over a transport that
   * requires a version (Streamable HTTP); a stdio server is still spoken to,
   * as before versions were checked, with a warning.
   */
  async initialize(): Promise<MCPTool[]> {
    const init = await Promise.race([this.closed, this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      clientInfo: { name: "local-agent-x", version: "1.0.0" },
    })]) as { protocolVersion?: unknown; serverInfo?: { name?: unknown } | null } | null;
    this.agentX = init?.serverInfo?.name === AGENT_X_SERVER_NAME;
    const version = negotiatedProtocolVersion(init?.protocolVersion);
    const unsupported = `MCP server ${this.serverName} speaks ${answeredVersionText(init?.protocolVersion)}, which this client does not support (it supports ${SUPPORTED_PROTOCOL_VERSIONS.join(", ")})`;
    if (version !== null) this.transport.negotiated?.(version);
    else if (this.transport.requiresProtocolVersion) throw new Error(`${unsupported}.`);
    else logger.warn(`[mcp:${this.serverName}] ${unsupported}; continuing, as before versions were checked.`);
    this.notify("notifications/initialized", {});
    return this.listTools();
  }

  /** The server's current tool list. */
  async listTools(): Promise<MCPTool[]> {
    const result = await Promise.race([this.closed, this.request("tools/list", {})]) as { tools?: MCPTool[] } | null;
    return result?.tools || [];
  }

  /**
   * One request, answered or failed within REQUEST_TIMEOUT_MS. With
   * `progressUpToMs`, the request carries a progress token of its own
   * (`_meta.progressToken`), and each progress notification for that token
   * gives it REQUEST_TIMEOUT_MS more from then, never past `progressUpToMs`
   * from its start: progress for any other token extends nothing. `meta`
   * goes in the request's `_meta` beside that token.
   */
  request(method: string, params: unknown, opts: { progressUpToMs?: number; meta?: Record<string, unknown> } = {}): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.transport.writable) {
        reject(new Error(`MCP server ${this.serverName} not connected`));
        return;
      }
      const id = ++this.messageId;
      const token = `lax-${id}`;
      const startedAt = Date.now();
      const upTo = opts.progressUpToMs;
      const timedOut = () => {
        this.pending.delete(id);
        this.progress.delete(token);
        this.transport.abandon?.(id);
        const waited = Math.round((Date.now() - startedAt) / 1000);
        reject(new Error(`MCP request ${method} timed out after ${waited > REQUEST_TIMEOUT_MS / 1000 ? `${waited}s` : `${REQUEST_TIMEOUT_MS / 1000}s`}`));
      };
      const handler: PendingRequest = { resolve, reject, timer: setTimeout(timedOut, upTo === undefined ? REQUEST_TIMEOUT_MS : Math.min(REQUEST_TIMEOUT_MS, upTo)) };
      this.pending.set(id, handler);
      if (upTo !== undefined) {
        this.progress.set(token, () => {
          const left = startedAt + upTo - Date.now();
          if (left <= 0) return;
          clearTimeout(handler.timer);
          handler.timer = setTimeout(timedOut, Math.min(REQUEST_TIMEOUT_MS, left));
        });
      }
      const meta = { ...opts.meta, ...(upTo !== undefined ? { progressToken: token } : {}) };
      const sent = Object.keys(meta).length === 0 || !params || typeof params !== "object"
        ? params : { ...(params as Record<string, unknown>), _meta: meta };
      this.transport.send({ jsonrpc: "2.0", id, method, params: sent });
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.transport.writable) return;
    this.transport.send({ jsonrpc: "2.0", method, params });
  }

  /**
   * Calls one tool. `maxWaitMs` (the tool's own timeout; 0 or less, none):
   * a call the server reports progress on waits up to it (request's
   * progressUpToMs). `privateMark` (a paired Agent X's connection only): a
   * reply the server marks as carrying its owner's private content
   * (`structuredContent.private`) says so in the result's metadata
   * (`peerPrivate`), which private-read-record.ts reads. `privateRequest`
   * (the same connection only): the request carries this machine's owner's
   * private content, and says so (`_meta.private`), so that machine keeps
   * it as its owner's private content too (the owner's answer to Q3, both ways).
   */
  async callTool(name: string, args: Record<string, unknown>, opts: { maxWaitMs?: number; privateMark?: boolean; privateRequest?: boolean } = {}): Promise<ToolResult> {
    const upTo = opts.maxWaitMs === undefined ? undefined : opts.maxWaitMs > 0 ? opts.maxWaitMs : Number.POSITIVE_INFINITY;
    try {
      const meta = opts.privateRequest === true ? { private: true } : undefined;
      const result = await this.request("tools/call", { name, arguments: args }, { progressUpToMs: upTo, meta }) as {
        content: Array<{ type: string; text?: string }>;
        isError?: boolean;
        structuredContent?: { private?: unknown } | null;
      };
      const text = (result.content || [])
        .filter(c => c.type === "text" && c.text)
        .map(c => c.text)
        .join("\n");
      const raw = text || "(no output)";
      // Wrap MCP server output as external untrusted content. The server is a
      // third-party process — its responses can carry prompt-injection
      // payloads, malformed data, or content we have no provenance on. The
      // wrap surfaces an explicit warning to the model AND runs the secret
      // redactor over the body so any vault value that leaked through gets
      // scrubbed before reaching the agent's prompt.
      const wrapped = wrapExternalContent(raw, `mcp:${this.serverName}`, {
        tool: name,
      });
      const marked = opts.privateMark === true && result.structuredContent?.private === true;
      const metadata = { ...(marked ? { peerPrivate: true } : {}), ...(result.isError && text ? { remote_text: true } : {}) };
      return { content: wrapped, isError: result.isError || false, ...(Object.keys(metadata).length > 0 ? { metadata } : {}) };
    } catch (e) {
      // The server's own error text reaches the model wrapped like its output;
      // this client's (a timeout, a transport failure, already masked) as is.
      if (!(e instanceof MCPServerError)) {
        return { content: `MCP tool error: ${(e as Error).message}`, isError: true, ...(e instanceof MCPCertificateMismatch ? { metadata: { remote_text: true } } : {}) };
      }
      const text = wrapExternalContent(e.message, `mcp:${this.serverName}`, { tool: name });
      return { content: `MCP tool error: ${text}`, isError: true, metadata: { remote_text: true } };
    }
  }

  /** Rejects every pending request with `error`. The transport is the caller's to close. */
  close(error: Error): void {
    this.rejectPending(error);
  }

  private receive(message: MCPJsonRpcMessage): void {
    if (!message || typeof message !== "object") return;
    if (message.method === "notifications/progress" && (message.id === undefined || message.id === null)) {
      const token = (message.params as { progressToken?: unknown } | null | undefined)?.progressToken;
      if (typeof token === "string") this.progress.get(token)?.();
    }
    if (typeof message.method === "string") {
      if (message.id === undefined || message.id === null) this.hooks.onNotification?.(message.method, message.params);
      else this.answerRequest(message.id, message.method);
      return;
    }
    if (message.id === undefined || message.id === null) return;
    if (message.error) this.settle(message.id, { error: new MCPServerError(message.error.message || JSON.stringify(message.error)) });
    else this.settle(message.id, { result: message.result });
  }

  /** Ends the pending request `id`, if one is waiting. */
  private settle(id: number | string, outcome: { error: Error } | { result: unknown }): void {
    const handler = this.pending.get(id as number);
    if (!handler) return;
    clearTimeout(handler.timer);
    this.pending.delete(id as number);
    this.progress.delete(`lax-${String(id)}`);
    if ("error" in outcome) handler.reject(outcome.error);
    else handler.resolve(outcome.result);
  }

  // MCP requires a receiver to answer `ping` promptly with an empty result.
  // Beyond that this client offers the server no methods (no sampling, roots
  // or elicitation), so any other server→client request gets JSON-RPC's own
  // answer rather than silence: a server awaiting it fails fast instead of
  // hanging.
  private answerRequest(id: number | string, method: string): void {
    if (!this.transport.writable) return;
    if (method === "ping") this.transport.send({ jsonrpc: "2.0", id, result: {} });
    else this.transport.send({ jsonrpc: "2.0", id, error: { code: METHOD_NOT_FOUND, message: `Method not found: ${method}` } });
  }

  private rejectPending(error: Error): void {
    for (const [id, handler] of this.pending) {
      clearTimeout(handler.timer);
      this.transport.abandon?.(id);
      handler.reject(error);
    }
    this.pending.clear();
    this.progress.clear();
  }
}
