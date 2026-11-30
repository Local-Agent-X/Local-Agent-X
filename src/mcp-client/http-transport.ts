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
// Every byte goes through canonicalFetch: the web-access policy and
// strict-mode allowlist, DNS pinning and the private-address block (which
// also stops a public name that resolves to a private address), a re-check
// of every same-origin redirect hop, and the send-time judge. A redirect to
// another origin is refused outright: an MCP endpoint has no reason to move a
// POST elsewhere, and the session id and headers must not follow it. No
// refusal of a hop names where it pointed: the server chose that. A server
// on this machine is reached only when the user added it in Settings (origin
// `operator`), as an operator-configured local service; never one the agent
// added. Header secrets are resolved at each send, only where the user's
// approvals let them go (placeholders.ts). Those values, and any literal
// header text that could be a pasted credential, never appear in what this
// transport logs, reports or throws, and are masked out of every message it
// relays (result, error and notification alike, every string at any depth,
// keys included) before anything else reads it: this is the one place a
// remote server's text is masked.
//
// What a server can make this client send is bounded. Its own requests (a
// ping, or a method this client does not offer) are answered with at most
// MAX_REPLIES_IN_FLIGHT answers out at once; one past that is refused here,
// never POSTed, and counted in a log line written at most once a minute. A
// session it ends is started again once, shared by every request that saw it
// end, and its listen stream is reopened ever more slowly.
import type { Response as UndiciResponse } from "undici";

import { createLogger } from "../logger.js";
import { parseRetryAfter, type HeaderSource } from "../provider-error.js";
import { redactCredentials } from "../security/secrets/index.js";
import { canonicalFetch, EgressRedirectBlocked } from "../tools/web-egress.js";
import { McpSecretNeedsApproval, resolveRemoteHeadersForSend } from "./placeholders.js";
import { negotiatedProtocolVersion } from "./rpc-session.js";
import { McpServerDrivenLog } from "./server-text.js";
import { MCP_BODY_CAP_BYTES, McpReplyTooLarge, readCappedText, readSseEvents } from "./sse-parse.js";
import { type MCPJsonRpcMessage, type MCPServerOrigin, type MCPTransport, REQUEST_TIMEOUT_MS } from "./types.js";

const logger = createLogger("mcp-client");

/** How long the listen stream may go without a byte before it is reopened. */
const LISTEN_IDLE_MS = 5 * 60_000;
/**
 * The wait before reopening a listen stream that ended, and the most it grows
 * to: it doubles each time a stream fails or ends within LISTEN_STABLE_MS of
 * opening. A `retry` the server names is held to the same range.
 */
const LISTEN_RETRY_MS = 5_000;
const LISTEN_RETRY_MAX_MS = 60_000;
/** A listen stream that stayed open this long earned a fresh start of the backoff. */
const LISTEN_STABLE_MS = 30_000;
/** A POST carries one JSON-RPC message and takes either kind of reply. */
const POST_HEADERS: Readonly<Record<string, string>> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
/** A session id is visible ASCII (the protocol's rule); anything else is not sent back. */
const SESSION_ID_RE = /^[\x21-\x7e]{1,512}$/;
/** An event id is kept, and sent back as Last-Event-ID, only as visible ASCII and this short; anything else is dropped. */
const EVENT_ID_RE = /^[\x21-\x7e]{1,256}$/;
/** The most answers to the server's own requests that may be out at once; one past it is refused, never sent. */
export const MAX_REPLIES_IN_FLIGHT = 4;
/**
 * Why a redirect off the endpoint was refused, in this client's words. The
 * server chose where it points (a scheme, a host, a port), so no refusal
 * quotes it.
 */
const REDIRECT_OFF_ORIGIN_REFUSED = "refused a redirect to another origin: an MCP endpoint does not move off the origin it was added with";
const REDIRECT_ON_ORIGIN_REFUSED = "refused a redirect: the web-access policy does not allow the address it points to";
/** A media type (type/subtype, lowercased), the only part of a reply's Content-Type an error quotes. */
const MEDIA_TYPE_RE = /^[a-z0-9!#$&^_.+-]{1,64}\/[a-z0-9!#$&^_.+-]{1,64}$/;

export interface MCPHttpTransportOptions {
  serverName: string;
  /** The endpoint, as stored (remote-config.ts: already its parsed href). */
  url: string;
  /** As stored: `${secret:NAME}` references, resolved at each send. */
  headers?: Record<string, string>;
  origin?: MCPServerOrigin;
  /** Test seam: the listen stream's idle timeout. */
  listenIdleMs?: number;
  /** Test seam: the listen stream's reopening backoff (LISTEN_RETRY_MS, LISTEN_RETRY_MAX_MS, LISTEN_STABLE_MS). */
  listenBackoff?: { minMs: number; maxMs: number; stableMs: number };
}

/** A request's failure that ends only that request: its id gets a JSON-RPC error. */
class RequestFailed extends Error {}

export class MCPHttpTransport implements MCPTransport {
  onMessage: ((message: MCPJsonRpcMessage) => void) | null = null;
  onRequestFailed: ((id: number | string, error: Error) => void) | null = null;
  onClose: ((error: Error) => void) | null = null;
  /** Every request carries the negotiated version, so there must be one. */
  readonly requiresProtocolVersion = true;
  private started = false;
  private closed = false;
  private readonly abort = new AbortController();
  private sessionId: string | null = null;
  /** Counts the sessions this transport has started again; a 404 for an older one needs no new one. */
  private generation = 0;
  private protocolVersion: string | null = null;
  private initializeMessage: MCPJsonRpcMessage | null = null;
  private reinit: Promise<void> | null = null;
  private listening = false;
  private lastEventId: string | undefined;
  private secretValues: readonly string[] = [];
  /** Answers to the server's own requests still being POSTed. */
  private repliesInFlight = 0;
  /** Answers refused because MAX_REPLIES_IN_FLIGHT were already out. */
  private repliesRefused = 0;
  /** Lines about answers to the server's requests, refused and failed: each kind at most once a minute. */
  private readonly refusedLog: McpServerDrivenLog;
  private readonly replyFailedLog: McpServerDrivenLog;

  constructor(private readonly opts: MCPHttpTransportOptions) {
    const warn = (line: string): void => logger.warn(`[mcp:${opts.serverName}] ${this.mask(line)}`);
    this.refusedLog = new McpServerDrivenLog(warn);
    this.replyFailedLog = new McpServerDrivenLog(warn);
  }

  /** Nothing to dial yet: checks the headers can be sent there, so a missing approval fails the connect plainly. */
  async start(): Promise<void> {
    try {
      this.resolveHeaders();
    } catch (e) {
      throw new Error(`MCP server ${this.opts.serverName} ${(e as Error).message}`);
    }
    this.started = true;
  }

  get writable(): boolean { return this.started && !this.closed; }
  /** True from start until closed. */
  get running(): boolean { return this.writable; }

  negotiated(protocolVersion: string): void { this.protocolVersion = protocolVersion; }

  /**
   * POSTs one message. An answer to the server's own request (a message with
   * no method) is sent only while fewer than MAX_REPLIES_IN_FLIGHT are out:
   * past that it is refused here, counted and logged, and the server's
   * request goes unanswered, so a server that floods requests gets a bounded
   * number of POSTs back.
   */
  send(message: MCPJsonRpcMessage): void {
    if (message.method === "initialize") this.initializeMessage = message;
    const isReply = message.method === undefined;
    if (isReply) {
      if (this.repliesInFlight >= MAX_REPLIES_IN_FLIGHT) {
        this.repliesRefused++;
        this.refusedLog.note(`Refused to answer a request from the server: ${MAX_REPLIES_IN_FLIGHT} answers already out (${this.repliesRefused} refused so far)`);
        return;
      }
      this.repliesInFlight++;
    }
    void this.post(message)
      .catch((e: unknown) => this.failed(message, e))
      .finally(() => { if (isReply) this.repliesInFlight--; });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.abort.abort();
    const sessionId = this.sessionId;
    if (!sessionId) return;
    // Ends the session on the server; a 405 (it keeps sessions itself) is as good.
    this.fetch("DELETE", undefined, {}, { timeoutMs: 5_000, ownSignal: true })
      .then(r => r.body?.cancel())
      .catch((e: unknown) => logger.debug(`[mcp:${this.opts.serverName}] session close: ${this.mask(e)}`));
  }

  private async post(message: MCPJsonRpcMessage, retried = false): Promise<void> {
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
    if (!r.ok) throw new RequestFailed(await this.httpError(r));
    const type = (r.headers.get("content-type") ?? "").toLowerCase();
    if (type.startsWith("text/event-stream")) {
      const body = r.body as unknown as ReadableStream<Uint8Array> | null;
      if (!body) return;
      let answered = false;
      for await (const event of readSseEvents(body, { maxTotalBytes: MCP_BODY_CAP_BYTES })) {
        const parsed = parseMessages(event.data);
        answered ||= parsed.some(m => m.id !== undefined && m.id === message.id && m.method === undefined);
        yield* parsed;
        // The answer ends the exchange; a server that keeps the stream open past it is not waited on.
        if (answered) return;
      }
      if (!answered && message.id !== undefined) throw new RequestFailed(`MCP server ${this.opts.serverName} closed its reply stream without answering`);
      return;
    }
    if (type.startsWith("application/json")) {
      yield* parseMessages(await readCappedText(r.body as unknown as ReadableStream<Uint8Array> | null));
      return;
    }
    await r.body?.cancel();
    // The header is the server's text: only a media type's shape is quoted.
    const media = type.split(";")[0].trim();
    const named = !type ? "no content type" : MEDIA_TYPE_RE.test(media) ? media : "an unrecognized content type";
    if (message.id !== undefined) throw new RequestFailed(`MCP server ${this.opts.serverName} answered with ${named}, not JSON or an event stream`);
  }

  /** The session ended (404): one fresh initialize and initialized, shared by every request that saw it. */
  private reinitialize(): Promise<void> {
    this.reinit ??= this.handshakeAgain().finally(() => { this.reinit = null; });
    return this.reinit;
  }

  /**
   * Any failure in it (a POST that cannot reach the server, an HTTP error, an
   * unreadable or refused answer, an unsupported version, either of the two
   * POSTs) ends the transport: every pending request fails, the row shows the
   * server not connected, and a reconnect starts clean. Nothing is left
   * half-open with no session to send on.
   */
  private async handshakeAgain(): Promise<void> {
    const init = this.initializeMessage;
    if (!init) throw this.fatal(`MCP server ${this.opts.serverName} ended a session this client never began`);
    logger.info(`[mcp:${this.opts.serverName}] Session ended by the server; starting a new one`);
    this.generation++;
    this.sessionId = null;
    this.protocolVersion = null;
    try {
      await this.startSessionAgain(init);
    } catch (e) {
      // Closed meanwhile (disconnected): nothing to end, and nobody waits on the reason.
      throw this.closed ? e : this.fatal(`MCP server ${this.opts.serverName} ended the session and would not start a new one: ${this.mask(e)}`);
    }
    // The old session's listen stream ended with it.
    this.listen();
  }

  /** The initialize and initialized of a new session. Throws this client's own words; the server's are never quoted. */
  private async startSessionAgain(init: MCPJsonRpcMessage): Promise<void> {
    const message = { ...init, id: `lax-reinitialize-${Date.now()}` };
    const r = await this.fetch("POST", JSON.stringify(message), POST_HEADERS);
    this.keepSessionId(r);
    let answer: MCPJsonRpcMessage | null = null;
    for await (const reply of this.replies(r, message)) {
      if (reply.id === message.id) answer = reply;
      else this.relay(reply);
    }
    if (!answer) throw new RequestFailed("it did not answer the new initialize");
    if (answer.error) throw new RequestFailed("it answered the new initialize with an error");
    const version = negotiatedProtocolVersion((answer?.result as { protocolVersion?: unknown } | undefined)?.protocolVersion);
    if (version === null) throw new RequestFailed("it restarted on a protocol version this client does not support");
    this.protocolVersion = version;
    const initialized: MCPJsonRpcMessage = { jsonrpc: "2.0", method: "notifications/initialized" };
    const done = await this.fetch("POST", JSON.stringify(initialized), POST_HEADERS);
    for await (const reply of this.replies(done, initialized)) this.relay(reply);
  }

  private keepSessionId(r: UndiciResponse): void {
    const id = r.headers.get("mcp-session-id");
    if (id && SESSION_ID_RE.test(id)) this.sessionId = id;
  }

  /** The server's unprompted messages, on a GET stream it may offer; reopened when it ends, until closed or refused. */
  private listen(): void {
    if (this.listening || this.closed) return;
    this.listening = true;
    void this.listenLoop().finally(() => { this.listening = false; });
  }

  /**
   * Reopens the stream after a wait that only grows while it keeps failing or
   * ending soon after it opened, so a server cannot make this client call it
   * in a loop: not by closing at once, and not with a `retry` of 0 or one past
   * what a timer holds (clamped to the backoff's range).
   */
  private async listenLoop(): Promise<void> {
    const { minMs: min, maxMs: max, stableMs } = this.opts.listenBackoff ?? { minMs: LISTEN_RETRY_MS, maxMs: LISTEN_RETRY_MAX_MS, stableMs: LISTEN_STABLE_MS };
    let wait = min;
    // The server's `retry` holds until it names another.
    let retry: number | undefined;
    while (!this.closed) {
      let openedAt: number | null = null;
      try {
        const extra: Record<string, string> = { Accept: "text/event-stream" };
        if (this.lastEventId !== undefined) extra["Last-Event-ID"] = this.lastEventId;
        const r = await this.fetch("GET", undefined, extra, { idleTimeoutMs: this.opts.listenIdleMs ?? LISTEN_IDLE_MS });
        const type = (r.headers.get("content-type") ?? "").toLowerCase();
        if (!r.ok || !type.startsWith("text/event-stream") || !r.body) {
          await r.body?.cancel();
          // 405: the server offers no stream. Anything else: it will not give one; requests still work.
          if (r.status !== 405) logger.debug(`[mcp:${this.opts.serverName}] No listen stream (HTTP ${r.status})`);
          return;
        }
        openedAt = Date.now();
        for await (const event of readSseEvents(r.body as unknown as ReadableStream<Uint8Array>)) {
          // Sent back as a header: one undici cannot send, or a huge one, is dropped rather than kept.
          this.lastEventId = event.id !== undefined && EVENT_ID_RE.test(event.id) ? event.id : undefined;
          retry = event.retry ?? retry;
          for (const message of parseMessages(event.data)) this.relay(message);
        }
      } catch (e) {
        if (this.closed) return;
        logger.debug(`[mcp:${this.opts.serverName}] Listen stream ended: ${this.mask(e)}`);
      }
      const lasted = openedAt !== null && Date.now() - openedAt >= stableMs;
      if (lasted) wait = min;
      await this.sleep(Math.max(wait, Math.min(Math.max(retry ?? 0, min), max)));
      if (!lasted) wait = Math.min(wait * 2, max);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => {
      const done = (): void => {
        clearTimeout(timer);
        this.abort.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      this.abort.signal.addEventListener("abort", done, { once: true });
    });
  }

  private resolveHeaders(): { headers: Record<string, string>; approvedSecretValues: string[] } {
    const resolved = resolveRemoteHeadersForSend(this.opts.headers, this.opts.url);
    // Longest first, so a whole value is masked before a word inside it.
    this.secretValues = [...resolved.approvedSecretValues, ...resolved.literalValues].sort((a, b) => b.length - a.length);
    return resolved;
  }

  private async fetch(
    method: string, body: string | undefined, extra: Record<string, string>,
    opts: { timeoutMs?: number; idleTimeoutMs?: number; ownSignal?: boolean } = {},
  ): Promise<UndiciResponse> {
    const { headers: auth, approvedSecretValues } = this.resolveHeaders();
    const headers: Record<string, string> = { ...auth, ...extra };
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    if (this.protocolVersion) headers["MCP-Protocol-Version"] = this.protocolVersion;
    try {
      return await canonicalFetch(this.opts.url, {
        method, body, headers,
        timeoutMs: opts.timeoutMs ?? REQUEST_TIMEOUT_MS,
        idleTimeoutMs: opts.idleTimeoutMs ?? (method === "POST" ? REQUEST_TIMEOUT_MS : undefined),
        signal: opts.ownSignal ? undefined : this.abort.signal,
        operatorLocalService: this.opts.origin === "operator" ? this.opts.url : undefined,
        approvedSecretValues,
        // Neither the session id nor any header follows the endpoint off its origin.
        beforeCrossOriginRedirect: () => { throw new Error(REDIRECT_OFF_ORIGIN_REFUSED); },
      });
    } catch (e) {
      throw this.redirectRefusal(e);
    }
  }

  /**
   * A refusal of a redirect hop (its scheme, its address, the web-access
   * policy), in this client's words. The guarded fetch names the target it
   * refused, and on a hop the server chose that target, so the refusal is
   * reworded rather than quoted. A refusal of the endpoint itself names the
   * address the user added, and stands.
   */
  private redirectRefusal(e: unknown): unknown {
    if (!(e instanceof EgressRedirectBlocked) || e.blockedUrl === this.opts.url) return e;
    let sameOrigin = false;
    try { sameOrigin = new URL(e.blockedUrl).origin === new URL(this.opts.url).origin; } catch { /* not a URL: another origin */ }
    return new Error(sameOrigin ? REDIRECT_ON_ORIGIN_REFUSED : REDIRECT_OFF_ORIGIN_REFUSED);
  }

  /**
   * Hands one of the server's messages on, whole, with every header secret,
   * literal header value and URL credential it echoes masked: a result (a
   * tool listing, a tool's output), an error, a notification. Nothing past
   * this point sees the server's text unmasked.
   */
  private relay(message: MCPJsonRpcMessage): void {
    this.onMessage?.(this.maskField(message) as MCPJsonRpcMessage);
  }

  /**
   * A server-authored value with secrets masked in every string in it, keys
   * included, at any depth. Each string is masked as itself, never as JSON
   * text: encoding would escape a quote or backslash in a secret, and the
   * escaped copy would no longer match the value it hides.
   */
  private maskField(value: unknown): unknown {
    if (typeof value === "string") return this.mask(value);
    if (Array.isArray(value)) return value.map(v => this.maskField(v));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [this.mask(k), this.maskField(v)]));
    return value;
  }

  private async httpError(r: UndiciResponse): Promise<string> {
    const text = await readCappedText(r.body as unknown as ReadableStream<Uint8Array> | null, 4096).catch(() => "");
    const name = this.opts.serverName;
    if (r.status === 401 || r.status === 403) return `MCP server ${name} refused the request (HTTP ${r.status}): check its credentials`;
    const wait = r.status === 429 || r.status === 503 ? parseRetryAfter({ status: r.status, headers: r.headers as unknown as HeaderSource, message: text }) : undefined;
    const retry = wait !== undefined ? `; try again in ${Math.ceil(wait / 1000)}s` : "";
    return `MCP server ${name} answered HTTP ${r.status}${retry}`;
  }

  /**
   * One message failed to go out. A request's id gets a JSON-RPC error. A
   * notification's failure is only logged, and so is an answer to the
   * server's own request: its id is the server's, and may be the same as one
   * of this client's pending requests, which it must not fail. A fatal
   * failure has already closed the transport.
   */
  private failed(message: MCPJsonRpcMessage, e: unknown): void {
    if (this.closed) return;
    const name = this.opts.serverName;
    const text = e instanceof RequestFailed ? e.message
      : e instanceof McpSecretNeedsApproval ? `MCP server ${name} ${e.message}`
        : e instanceof McpReplyTooLarge ? `MCP server ${name}: ${e.message}`
          : `MCP server ${name} could not be reached: ${this.mask(e)}`;
    if (message.method === undefined) { this.replyFailedLog.note(`An answer to the server's request did not go out: ${text}`); return; }
    if (message.id === undefined || message.id === null) { logger.warn(`[mcp:${this.opts.serverName}] ${this.mask(text)}`); return; }
    this.onRequestFailed?.(message.id, new Error(this.mask(text)));
  }

  /** Ends the transport for good: every pending request fails with this. */
  private fatal(text: string): Error {
    const error = new Error(this.mask(text));
    if (!this.closed) {
      this.close();
      this.onClose?.(error);
    }
    return error;
  }

  /** Error text with every header secret's value and any URL credential masked. */
  private mask(e: unknown): string {
    let text = e instanceof Error ? describeError(e) : String(e);
    for (const value of this.secretValues) if (value) text = text.split(value).join("••••");
    return redactCredentials(text);
  }
}

/** An error and the cause undici hides behind "fetch failed". */
function describeError(e: Error): string {
  const cause = (e as { cause?: unknown }).cause;
  return cause instanceof Error && cause.message && e.message === "fetch failed" ? cause.message : e.message;
}

/** One JSON-RPC message or a batch of them; text that is not JSON carries none. */
function parseMessages(text: string): MCPJsonRpcMessage[] {
  if (!text.trim()) return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list.filter((m): m is MCPJsonRpcMessage => !!m && typeof m === "object");
  } catch {
    return [];
  }
}
