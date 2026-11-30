import { wrapExternalContent } from "../sanitize.js";
import type { ToolResult } from "../types.js";
import {
  type MCPJsonRpcMessage,
  type MCPTool,
  type MCPTransport,
  type PendingRequest,
  PROTOCOL_VERSION,
  REQUEST_TIMEOUT_MS,
} from "./types.js";

/** JSON-RPC's "Method not found". */
const METHOD_NOT_FOUND = -32601;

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
  // Rejects when the transport closes. The handshake races it, so a pipe
  // that fails before or between the handshake's requests still fails it.
  private readonly closed: Promise<never>;
  private rejectClosed!: (error: Error) => void;

  constructor(private readonly transport: MCPTransport, private readonly serverName: string, private readonly hooks: MCPRpcSessionHooks = {}) {
    this.closed = new Promise<never>((_resolve, reject) => { this.rejectClosed = reject; });
    this.closed.catch(() => { /* observed by the handshake race only */ });
    transport.onMessage = (message) => this.receive(message);
    transport.onClose = (error) => {
      this.rejectClosed(error);
      this.rejectPending(error);
      this.hooks.onClose?.(error);
    };
  }

  /** The MCP handshake, then tool discovery. Resolves with the server's tools. */
  async initialize(): Promise<MCPTool[]> {
    await Promise.race([this.closed, this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      clientInfo: { name: "local-agent-x", version: "1.0.0" },
    })]);
    this.notify("notifications/initialized", {});
    const result = await Promise.race([this.closed, this.request("tools/list", {})]) as { tools: MCPTool[] };
    return result.tools || [];
  }

  request(method: string, params: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.transport.writable) {
        reject(new Error(`MCP server ${this.serverName} not connected`));
        return;
      }
      const id = ++this.messageId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request ${method} timed out after ${REQUEST_TIMEOUT_MS / 1000}s`));
      }, REQUEST_TIMEOUT_MS);

      this.pending.set(id, { resolve, reject, timer });
      this.transport.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.transport.writable) return;
    this.transport.send({ jsonrpc: "2.0", method, params });
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    try {
      const result = await this.request("tools/call", { name, arguments: args }) as {
        content: Array<{ type: string; text?: string }>;
        isError?: boolean;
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
      return { content: wrapped, isError: result.isError || false };
    } catch (e) {
      return { content: `MCP tool error: ${(e as Error).message}`, isError: true };
    }
  }

  /** Rejects every pending request with `error`. The transport is the caller's to close. */
  close(error: Error): void {
    this.rejectPending(error);
  }

  private receive(message: MCPJsonRpcMessage): void {
    if (!message || typeof message !== "object") return;
    if (typeof message.method === "string") {
      if (message.id === undefined || message.id === null) this.hooks.onNotification?.(message.method, message.params);
      else this.answerRequest(message.id, message.method);
      return;
    }
    if (message.id === undefined || message.id === null) return;
    const handler = this.pending.get(message.id as number);
    if (!handler) return;
    clearTimeout(handler.timer);
    this.pending.delete(message.id as number);
    if (message.error) handler.reject(new Error(message.error.message || JSON.stringify(message.error)));
    else handler.resolve(message.result);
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
    for (const [, handler] of this.pending) {
      clearTimeout(handler.timer);
      handler.reject(error);
    }
    this.pending.clear();
  }
}
