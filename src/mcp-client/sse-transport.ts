// A remote MCP server over the older HTTP+SSE transport (the protocol's
// 2024-11-05 shape, which servers still speak). A GET to the address opens
// an event stream; the server's first `endpoint` event names where to POST
// messages, and every reply and unprompted message arrives on the stream as
// a `message` event. The POSTs themselves are answered with no message.
//
// The endpoint is the server's choice, so it is taken only on the origin the
// user added: a relative path, or an absolute address with the same scheme,
// host and port and no credentials in it. Any other is refused with this
// client's own words, never the address the server named, and the transport
// ends. Everything else a remote transport guarantees (the guarded fetch, an
// idle timeout on the stream, masking everything the server sends, the bound
// on answers to the server's own requests, the event size cap, the event-id
// rule and the reopening backoff) comes from the shared base
// (remote-transport-base.ts), exactly as for Streamable HTTP.
//
// When the stream ends, the requests still waiting for an answer on it fail
// at once, it is reopened at the shared backoff, and sends wait for the new
// endpoint; a request the session gives up on while it waits is never sent.
// The server's session lived on the old stream, so on the new one
// the handshake is done again (one initialize and initialized) before
// anything else goes out; any failure in that ends the transport.
import type { Response as UndiciResponse } from "undici";

import { createLogger } from "../logger.js";
import { describeMcpMediaType, McpNeedsSignIn, MCPRemoteTransportBase, MCPRequestFailed, parseMcpMessages } from "./remote-transport-base.js";
import type { SseEvent } from "./sse-parse.js";
import { type MCPJsonRpcMessage, REQUEST_TIMEOUT_MS } from "./types.js";

const logger = createLogger("mcp-client");

/** The longest endpoint event taken; a longer one is refused. */
const MAX_ENDPOINT_CHARS = 2_048;
const POST_HEADERS: Readonly<Record<string, string>> = { "Content-Type": "application/json" };

/** A value some later step waits for, settled once. */
class Waiting<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T | PromiseLike<T>) => void;
  reject!: (error: Error) => void;
  constructor() {
    this.promise = new Promise<T>((resolve, reject) => { this.resolve = resolve; this.reject = reject; });
    this.promise.catch(() => { /* a waiter, if any, sees it */ });
  }
}

/**
 * The address an endpoint event names, resolved against the stream's
 * address: kept only on the same origin, with no credentials, no longer than
 * MAX_ENDPOINT_CHARS; otherwise null.
 */
export function sameOriginMcpEndpoint(data: string, streamUrl: string): string | null {
  const text = data.trim();
  if (!text || text.length > MAX_ENDPOINT_CHARS) return null;
  let url: URL;
  try { url = new URL(text, streamUrl); } catch { return null; }
  if (url.origin !== new URL(streamUrl).origin || url.username || url.password) return null;
  url.hash = "";
  return url.href;
}

export class MCPSseTransport extends MCPRemoteTransportBase {
  /** Where messages are POSTed, from this stream's endpoint event; null while the stream is down. */
  private endpoint: string | null = null;
  /** Settles with the endpoint once messages may be sent on it: after the endpoint event, and after a handshake on a reopened stream. */
  private ready = new Waiting<string>();
  /** True once the first stream named an endpoint (start succeeded). */
  private joined = false;
  /** This client's requests waiting for the endpoint, not yet sent, by id; one abandoned meanwhile is taken out. */
  private readonly unsent = new Set<number | string>();
  /** This client's requests sent and not yet answered on the stream, by id, with when they were sent. */
  private readonly awaiting = new Map<number | string, number>();
  /** The answer a handshake on a reopened stream waits for. */
  private rejoinAnswer: { id: number | string; waiting: Waiting<MCPJsonRpcMessage | null> } | null = null;

  /** Opens the stream and waits for the endpoint it names. Rejects, in this client's words, when there is none. */
  override async start(): Promise<void> {
    await super.start();
    void this.streamLoop({ event: e => this.onEvent(e), refused: r => this.onRefused(r), ended: e => this.onEnded(e) });
    const timer = setTimeout(() => this.ready.reject(new Error(`MCP server ${this.opts.serverName} named no message endpoint within ${REQUEST_TIMEOUT_MS / 1000}s`)), REQUEST_TIMEOUT_MS);
    timer.unref?.();
    try { await this.ready.promise; } finally { clearTimeout(timer); }
  }

  override close(): void {
    if (this.closed) return;
    super.close();
    this.ready.reject(new Error(`MCP server ${this.opts.serverName} not connected`));
    this.rejoinAnswer?.waiting.reject(new Error(`MCP server ${this.opts.serverName} not connected`));
  }

  protected override serverChosenUrl(): string | null { return this.endpoint; }

  /** The session gave up on this request: still waiting for the endpoint, it is not sent. */
  abandon(id: number | string): void { this.unsent.delete(id); }

  protected async post(message: MCPJsonRpcMessage): Promise<void> {
    const id = message.method !== undefined ? message.id : undefined;
    if (id !== undefined && id !== null) this.unsent.add(id);
    const endpoint = await this.ready.promise;
    if (id !== undefined && id !== null) {
      // Abandoned while it waited: its caller was already told it failed, and may have asked again.
      if (!this.unsent.delete(id)) return;
      this.expectAnswer(id);
    }
    try {
      await this.postTo(endpoint, message);
    } catch (e) {
      if (id !== undefined && id !== null) this.awaiting.delete(id);
      throw e;
    }
  }

  private async postTo(endpoint: string, message: MCPJsonRpcMessage): Promise<void> {
    const r = await this.fetch("POST", JSON.stringify(message), POST_HEADERS, { url: endpoint });
    if (!r.ok) throw new MCPRequestFailed(await this.httpError(r));
    await r.body?.cancel();
  }

  /** Notes a request as waiting for its answer; one older than a request's timeout no longer is. */
  private expectAnswer(id: number | string): void {
    const now = performance.now();
    for (const [old, at] of this.awaiting) if (now - at > REQUEST_TIMEOUT_MS) this.awaiting.delete(old);
    this.awaiting.set(id, now);
  }

  private onEvent(event: SseEvent): void {
    if (event.event === "endpoint") { this.onEndpoint(event.data); return; }
    if (event.event !== "message") return;
    for (const message of parseMcpMessages(event.data)) {
      const id = message.method === undefined ? message.id : undefined;
      if (id !== undefined && id !== null) {
        const rejoin = this.rejoinAnswer;
        if (rejoin?.id === id) { rejoin.waiting.resolve(message); continue; }
        this.awaiting.delete(id);
      }
      this.relay(message);
    }
  }

  /** The first endpoint event on each stream; any later one on the same stream is ignored. */
  private onEndpoint(data: string): void {
    if (this.endpoint !== null) return;
    const endpoint = sameOriginMcpEndpoint(data, this.opts.url);
    if (endpoint === null) {
      // This client's words only: the address the server named is never quoted.
      const refused = `MCP server ${this.opts.serverName} named a message endpoint off the origin it was added with; refused: an MCP endpoint does not move off its origin`;
      this.ready.reject(new Error(refused));
      this.fatal(refused);
      return;
    }
    this.endpoint = endpoint;
    if (!this.joined) { this.joined = true; this.ready.resolve(endpoint); return; }
    const ready = this.ready;
    this.handshakeAgain(message => this.askOnStream(endpoint, message), message => this.postTo(endpoint, message))
      .then(() => ready.resolve(endpoint), (e: Error) => ready.reject(e));
  }

  /** A fresh initialize POSTed to the new endpoint; its answer arrives on the stream, within a request's timeout. */
  private async askOnStream(endpoint: string, message: MCPJsonRpcMessage): Promise<MCPJsonRpcMessage | null> {
    const waiting = new Waiting<MCPJsonRpcMessage | null>();
    this.rejoinAnswer = { id: message.id!, waiting };
    const timer = setTimeout(() => waiting.resolve(null), REQUEST_TIMEOUT_MS);
    timer.unref?.();
    try {
      await this.postTo(endpoint, message);
      return await waiting.promise;
    } finally {
      clearTimeout(timer);
      this.rejoinAnswer = null;
    }
  }

  /** The GET was answered with no event stream: the connect fails; once connected, the transport ends unless the server is only busy. */
  private async onRefused(r: UndiciResponse): Promise<boolean> {
    const text = r.ok
      ? `MCP server ${this.opts.serverName} answered with ${describeMcpMediaType((r.headers.get("content-type") ?? "").toLowerCase())}, not an event stream`
      : await this.httpError(r);
    await r.body?.cancel().catch(() => { /* already read */ });
    if (!this.joined) { this.ready.reject(new Error(text)); return true; }
    // Busy or briefly down: tried again at the backoff, as a stream that ended.
    if (r.status === 429 || r.status >= 500) { logger.debug(`[mcp:${this.opts.serverName}] Event stream not reopened yet (HTTP ${r.status})`); return false; }
    this.fatal(`${text}; its event stream could not be reopened`);
    return true;
  }

  /** The stream ended or failed: before the endpoint, the connect fails; after, what waits on it fails and it is reopened. */
  private onEnded(error: unknown): boolean {
    const name = this.opts.serverName;
    if (!this.joined) {
      // A sign-in it needs keeps its class, so the row offers Sign in.
      this.ready.reject(error instanceof McpNeedsSignIn ? error
        : new Error(error === undefined ? `MCP server ${name} closed its event stream without naming a message endpoint` : this.failureText(error)));
      return true;
    }
    if (error !== undefined) logger.debug(`[mcp:${name}] Event stream ended: ${this.mask(error)}`);
    // Only the user's sign-in can reopen it: the connection ends, saying so.
    if (error instanceof McpNeedsSignIn) { this.fatal(error.message); return true; }
    this.endpoint = null;
    // Sends wait for the next endpoint, a send already waiting included.
    const next = new Waiting<string>();
    this.ready.resolve(next.promise);
    this.ready = next;
    this.rejoinAnswer?.waiting.resolve(null);
    const lost = new Error(`MCP server ${name}'s event stream ended before it answered`);
    for (const id of this.awaiting.keys()) this.onRequestFailed?.(id, lost);
    this.awaiting.clear();
    return false;
  }
}
