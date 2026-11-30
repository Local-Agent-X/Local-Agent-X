// A remote MCP server over Streamable HTTP (the protocol's 2025-03-26 and
// later transport). Each JSON-RPC message is POSTed to the server's one
// endpoint; a request is answered with a JSON body or an event stream, a
// notification or response with 202. The server may issue a session id at
// initialize, which goes on every later request with the negotiated protocol
// version; a 404 on a live session means it ended, and one fresh initialize
// is tried before the transport gives up. Closing ends the session with a
// DELETE. A GET stream, when the server offers one (405 when not), carries
// what it sends unprompted.
//
// The guarded fetch, the masking of everything the server sends, the bound
// on answers to the server's own requests and the GET stream's backoff are
// the remote transports' shared base (remote-transport-base.ts). An
// initialize answered 400, 404 or 405 fails as MCPInitializeRefused, which
// is how a connect set to `auto` knows to try the older HTTP+SSE transport
// (sse-transport.ts).
import type { Response as UndiciResponse } from "undici";

import { createLogger } from "../logger.js";
import { readCappedText } from "../net/capped-body.js";
import { describeMcpMediaType, MCPInitializeRefused, McpNeedsSignIn, MCPRemoteTransportBase, MCPRequestFailed, parseMcpMessages } from "./remote-transport-base.js";
import { MCP_BODY_CAP_BYTES, readSseEvents } from "./sse-parse.js";
import type { MCPJsonRpcMessage } from "./types.js";

const logger = createLogger("mcp-client");

/** A POST carries one JSON-RPC message and takes either kind of reply. */
const POST_HEADERS: Readonly<Record<string, string>> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
/** A session id is visible ASCII (the protocol's rule); anything else is not sent back. */
const SESSION_ID_RE = /^[\x21-\x7e]{1,512}$/;
/** What an initialize may be answered with when the address speaks the older HTTP+SSE transport instead (the protocol's backwards-compatibility check). */
const LEGACY_TRANSPORT_STATUSES = new Set([400, 404, 405]);

export class MCPHttpTransport extends MCPRemoteTransportBase {
  private sessionId: string | null = null;
  /** Counts the sessions this transport has started again; a 404 for an older one needs no new one. */
  private generation = 0;
  private reinit: Promise<void> | null = null;
  private listening = false;

  override close(): void {
    if (this.closed) return;
    const sessionId = this.sessionId;
    super.close();
    if (!sessionId) return;
    // Ends the session on the server; a 405 (it keeps sessions itself) is as good.
    this.fetch("DELETE", undefined, {}, { timeoutMs: 5_000, ownSignal: true })
      .then(r => r.body?.cancel())
      .catch((e: unknown) => logger.debug(`[mcp:${this.opts.serverName}] session close: ${this.mask(e)}`));
  }

  protected override requestHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    if (this.protocolVersion) headers["MCP-Protocol-Version"] = this.protocolVersion;
    return headers;
  }

  protected async post(message: MCPJsonRpcMessage, retried = false): Promise<void> {
    // A session being started again is waited for, so nothing goes out on the one that ended.
    if (this.reinit && message.method !== "initialize") await this.reinit;
    const sentOn = this.sessionId ? this.generation : null;
    const r = await this.fetch("POST", JSON.stringify(message), POST_HEADERS);
    if (r.status === 404 && sentOn !== null && message.method !== "initialize") {
      await r.body?.cancel();
      if (retried) throw this.fatal(`MCP server ${this.opts.serverName} ended the session again right after it was restarted`);
      // Only a 404 for the current session starts a new one; one for a session
      // already replaced (another request saw it end first) is sent again on its successor.
      if (sentOn === this.generation) await this.reinitialize();
      return this.post(message, true);
    }
    if (message.method === "initialize") this.keepSessionId(r);
    for await (const reply of this.replies(r, message)) this.relay(reply);
    if (message.method === "notifications/initialized") this.listen();
  }

  /** The messages a POST's response carries: none (202), one JSON body, or an event stream's. */
  private async *replies(r: UndiciResponse, message: MCPJsonRpcMessage): AsyncGenerator<MCPJsonRpcMessage> {
    if (r.status === 202) { await r.body?.cancel(); return; }
    if (!r.ok) {
      const text = await this.httpError(r);
      // No session yet: the address may speak the older transport instead.
      if (message.method === "initialize" && !this.sessionId && LEGACY_TRANSPORT_STATUSES.has(r.status)) throw new MCPInitializeRefused(text, r.status);
      throw new MCPRequestFailed(text);
    }
    const type = (r.headers.get("content-type") ?? "").toLowerCase();
    if (type.startsWith("text/event-stream")) {
      const body = r.body as unknown as ReadableStream<Uint8Array> | null;
      if (!body) return;
      let answered = false;
      for await (const event of readSseEvents(body, { maxTotalBytes: MCP_BODY_CAP_BYTES })) {
        const parsed = parseMcpMessages(event.data);
        answered ||= parsed.some(m => m.id !== undefined && m.id === message.id && m.method === undefined);
        yield* parsed;
        // The answer ends the exchange; a server that keeps the stream open past it is not waited on.
        if (answered) return;
      }
      if (!answered && message.id !== undefined) throw new MCPRequestFailed(`MCP server ${this.opts.serverName} closed its reply stream without answering`);
      return;
    }
    if (type.startsWith("application/json")) {
      yield* parseMcpMessages(await readCappedText(r.body as unknown as ReadableStream<Uint8Array> | null, MCP_BODY_CAP_BYTES));
      return;
    }
    await r.body?.cancel();
    if (message.id !== undefined) throw new MCPRequestFailed(`MCP server ${this.opts.serverName} answered with ${describeMcpMediaType(type)}, not JSON or an event stream`);
  }

  /** The session ended (404): one fresh initialize and initialized, shared by every request that saw it. */
  private reinitialize(): Promise<void> {
    this.reinit ??= this.startSessionAgain().finally(() => { this.reinit = null; });
    return this.reinit;
  }

  private async startSessionAgain(): Promise<void> {
    if (this.initializeMessage) {
      this.generation++;
      this.sessionId = null;
      this.protocolVersion = null;
    }
    await this.handshakeAgain(message => this.askOnPost(message), message => this.tellOnPost(message));
    // The old session's listen stream ended with it.
    this.listen();
  }

  /** A fresh initialize POSTed, its answer read from the POST's reply; anything else in that reply is relayed. */
  private async askOnPost(message: MCPJsonRpcMessage): Promise<MCPJsonRpcMessage | null> {
    const r = await this.fetch("POST", JSON.stringify(message), POST_HEADERS);
    this.keepSessionId(r);
    let answer: MCPJsonRpcMessage | null = null;
    for await (const reply of this.replies(r, message)) {
      if (reply.id === message.id) answer = reply;
      else this.relay(reply);
    }
    return answer;
  }

  private async tellOnPost(message: MCPJsonRpcMessage): Promise<void> {
    const done = await this.fetch("POST", JSON.stringify(message), POST_HEADERS);
    for await (const reply of this.replies(done, message)) this.relay(reply);
  }

  private keepSessionId(r: UndiciResponse): void {
    const id = r.headers.get("mcp-session-id");
    if (id && SESSION_ID_RE.test(id)) this.sessionId = id;
  }

  /** The server's unprompted messages, on a GET stream it may offer; reopened when it ends, until closed or refused. */
  private listen(): void {
    if (this.listening || this.closed) return;
    this.listening = true;
    void this.streamLoop({
      event: event => { for (const message of parseMcpMessages(event.data)) this.relay(message); },
      refused: async r => {
        await r.body?.cancel();
        // 405: the server offers no stream. Anything else: it will not give one; requests still work.
        if (r.status !== 405) logger.debug(`[mcp:${this.opts.serverName}] No listen stream (HTTP ${r.status})`);
        return true;
      },
      ended: e => {
        if (e !== undefined) logger.debug(`[mcp:${this.opts.serverName}] Listen stream ended: ${this.mask(e)}`);
        // Only the user's sign-in reopens it; requests still say so.
        return e instanceof McpNeedsSignIn;
      },
    }).finally(() => { this.listening = false; });
  }
}
