// What every transport to a remote MCP server shares, whichever wire it
// speaks (Streamable HTTP, http-transport.ts; the older HTTP+SSE pair,
// sse-transport.ts). Each one is a subclass, so none of this is written twice.
//
// Every byte goes through canonicalFetch: the web-access policy and
// strict-mode allowlist, DNS pinning and the private-address block (which
// also stops a public name that resolves to a private address), a re-check
// of every same-origin redirect hop, and the send-time judge. A redirect to
// another origin is refused outright: an MCP endpoint has no reason to move a
// request elsewhere, and neither its session nor its headers may follow it.
// No refusal of an address the server chose names it. A server on this
// machine is reached only when the user added it in Settings (origin
// `operator`), as an operator-configured local service; never one the agent
// added. A server on the local network is reached at its own origin only
// (allowPrivateOrigin, from remote-config.ts privateOriginGrant): one
// written as such a device whoever added it, since the agent's add went
// through a card that named the address as local; one whose public name
// resolves there only when the user added it in Settings. Header secrets are resolved at each send,
// only where the user's approvals let them go (placeholders.ts). Those values, and any literal
// header text that could be a pasted credential, never appear in what a
// transport logs, reports or throws, and are masked out of every message it
// relays (result, error and notification alike, every string at any depth,
// keys included) before anything else reads it: relay() is the one place a
// remote server's text is masked.
//
// What a server can make this client send is bounded. Its own requests (a
// ping, or a method this client does not offer) are answered with at most
// MAX_REPLIES_IN_FLIGHT answers out at once; one past that is refused here,
// never POSTed, and counted in a log line written at most once a minute. A
// GET stream that ends is reopened ever more slowly, a `retry` the server
// names held to the same range, and an event id is sent back only in a safe
// shape.
import type { Response as UndiciResponse } from "undici";

import { createLogger } from "../logger.js";
import { parseRetryAfter, type HeaderSource } from "../provider-error.js";
import { readCappedText, ReplyTooLarge } from "../net/capped-body.js";
import { redactCredentials } from "../security/secrets/index.js";
import { quotesCertificateNames } from "../tools/email-login-help.js";
import { canonicalFetch, EgressRedirectBlocked } from "../tools/web-egress.js";
import type { McpBearerAuth } from "./oauth-bearer.js";
import { parseBearerChallenge } from "./oauth-discovery.js";
import { pairedPeerToken } from "./peer-pairing.js";
import { McpSecretNeedsApproval, resolveRemoteHeadersForSend } from "./placeholders.js";
import { privateOriginGrant } from "./remote-config.js";
import { MCPCertificateMismatch, negotiatedProtocolVersion } from "./rpc-session.js";
import { McpServerDrivenLog } from "./server-text.js";
import { readSseEvents, type SseEvent } from "./sse-parse.js";
import { type MCPJsonRpcMessage, type MCPServerOrigin, type MCPTransport, REQUEST_TIMEOUT_MS } from "./types.js";

const logger = createLogger("mcp-client");

/** How long a GET stream may go without a byte before it is reopened. */
const LISTEN_IDLE_MS = 5 * 60_000;
/**
 * The wait before reopening a GET stream that ended, and the most it grows
 * to: it doubles each time a stream fails or ends within LISTEN_STABLE_MS of
 * opening. A `retry` the server names is held to the same range.
 */
const LISTEN_RETRY_MS = 5_000;
const LISTEN_RETRY_MAX_MS = 60_000;
/** A stream that stayed open this long earned a fresh start of the backoff. */
const LISTEN_STABLE_MS = 30_000;
/** An event id is kept, and sent back as Last-Event-ID, only as visible ASCII and this short; anything else is dropped. */
const EVENT_ID_RE = /^[\x21-\x7e]{1,256}$/;
/** The most answers to the server's own requests that may be out at once; one past it is refused, never sent. */
export const MAX_REPLIES_IN_FLIGHT = 4;
/**
 * Why a request was refused, in this client's words. The server chose where
 * a redirect points (a scheme, a host, a port) and where the HTTP+SSE
 * transport posts, so no refusal quotes either.
 */
const REDIRECT_OFF_ORIGIN_REFUSED = "refused a redirect to another origin: an MCP endpoint does not move off the origin it was added with";
const REDIRECT_ON_ORIGIN_REFUSED = "refused a redirect: the web-access policy does not allow the address it points to";
const SERVER_CHOSEN_REFUSED = "refused the message endpoint the server named: the web-access policy does not allow it";
/** A media type (type/subtype, lowercased), the only part of a reply's Content-Type an error quotes. */
const MEDIA_TYPE_RE = /^[a-z0-9!#$&^_.+-]{1,64}\/[a-z0-9!#$&^_.+-]{1,64}$/;

export interface MCPRemoteTransportOptions {
  serverName: string;
  /** The address as stored (remote-config.ts: already its parsed href). */
  url: string;
  /** As stored: `${secret:NAME}` references, resolved at each send. */
  headers?: Record<string, string>;
  origin?: MCPServerOrigin;
  /** The user's sign-in to this server (oauth-bearer.ts), sent as `Authorization: Bearer` on every request to it. */
  auth?: McpBearerAuth;
  /**
   * Another Agent X this machine paired with: its certificate's pin. Every
   * request goes only over a connection showing it (canonicalFetch's
   * pinnedOrigin), with the token that machine issued at pairing
   * (peer-pairing.ts pairedPeerToken, kept for this entry's name and this pin).
   */
  peerPin?: string;
  /** Test seam: a GET stream's idle timeout. */
  listenIdleMs?: number;
  /** Test seam: a GET stream's reopening backoff (LISTEN_RETRY_MS, LISTEN_RETRY_MAX_MS, LISTEN_STABLE_MS). */
  listenBackoff?: { minMs: number; maxMs: number; stableMs: number };
}

/** A request's failure that ends only that request: its id gets a JSON-RPC error. This client's words. */
export class MCPRequestFailed extends Error {}

/**
 * Streamable HTTP's initialize POST was answered 400, 404 or 405: what the
 * protocol's backwards-compatibility check reads as an address that may speak
 * the older HTTP+SSE transport instead.
 */
export class MCPInitializeRefused extends MCPRequestFailed {
  constructor(message: string, readonly status: number) { super(message); }
}

/**
 * The server answered 401 and only a sign-in by the user can fix it (no
 * sign-in, or one that can no longer be renewed). The words tell the model to
 * ask the user, never to open anything itself.
 */
export class McpNeedsSignIn extends MCPRequestFailed {
  constructor(serverName: string) {
    super(`MCP server ${serverName} needs the user to sign in: ask them to press Sign in for it under Settings → Tools & Integrations → MCP Servers, then try again`);
    this.name = "McpNeedsSignIn";
  }
}

/** What a transport does with its GET stream (streamLoop). */
export interface MCPStreamHandlers {
  /** One event from the open stream. */
  event(event: SseEvent): void;
  /** The GET was answered with something other than an event stream (its body unread); true: stop reopening. */
  refused(r: UndiciResponse): Promise<boolean>;
  /** The stream ended, or failed (`error`); true: stop reopening. */
  ended(error: unknown): boolean;
}

export abstract class MCPRemoteTransportBase implements MCPTransport {
  onMessage: ((message: MCPJsonRpcMessage) => void) | null = null;
  onRequestFailed: ((id: number | string, error: Error) => void) | null = null;
  onClose: ((error: Error) => void) | null = null;
  /** A remote server is spoken to only on a version this client reads. */
  readonly requiresProtocolVersion = true;
  protected started = false;
  protected closed = false;
  protected readonly abort = new AbortController();
  /** The version initialize settled on. */
  protected protocolVersion: string | null = null;
  /** This client's initialize, kept for a session started again. */
  protected initializeMessage: MCPJsonRpcMessage | null = null;
  private lastEventId: string | undefined;
  private secretValues: readonly string[] = [];
  /** Answers to the server's own requests still being sent. */
  private repliesInFlight = 0;
  /** Answers refused because MAX_REPLIES_IN_FLIGHT were already out. */
  private repliesRefused = 0;
  /** Lines about answers to the server's requests, refused and failed: each kind at most once a minute. */
  private readonly refusedLog: McpServerDrivenLog;
  private readonly replyFailedLog: McpServerDrivenLog;

  constructor(protected readonly opts: MCPRemoteTransportOptions) {
    const warn = (line: string): void => logger.warn(`[mcp:${opts.serverName}] ${this.mask(line)}`);
    this.refusedLog = new McpServerDrivenLog(warn);
    this.replyFailedLog = new McpServerDrivenLog(warn);
  }

  /** Checks the headers can be sent to the address, so a missing approval fails the connect plainly. */
  async start(): Promise<void> {
    try {
      this.resolveHeaders();
      this.peerBearer();
    } catch (e) {
      throw new Error(`MCP server ${this.opts.serverName} ${(e as Error).message}`);
    }
    this.started = true;
  }

  /** A paired Agent X's token, or null for any other server; throws when pairing kept none for this entry and pin. */
  private peerBearer(): string | null {
    if (!this.opts.peerPin) return null;
    const token = pairedPeerToken(this.opts.serverName, this.opts.peerPin);
    if (!token) throw new MCPRequestFailed("is another Agent X with no key kept for it on this machine: pair the two machines again in Settings");
    return token;
  }

  get writable(): boolean { return this.started && !this.closed; }
  /** True from start until closed. */
  get running(): boolean { return this.writable; }

  negotiated(protocolVersion: string): void { this.protocolVersion = protocolVersion; }

  /**
   * Sends one message. An answer to the server's own request (a message with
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
  }

  /** Puts one message on the wire; throws MCPRequestFailed for a failure that ends only this request. */
  protected abstract post(message: MCPJsonRpcMessage): Promise<void>;

  /** What this transport adds to every request (Streamable HTTP's session id and version). */
  protected requestHeaders(): Record<string, string> { return {}; }

  /**
   * Opens the GET stream at the address, reads it, and reopens it when it
   * ends, until closed or a handler says to stop. The wait before reopening
   * only grows while it keeps failing or ending soon after it opened, so a
   * server cannot make this client call it in a loop: not by closing at
   * once, and not with a `retry` of 0 or one past what a timer holds
   * (clamped to the backoff's range). How long a stream lasted is measured
   * with performance.now(), so a wall-clock jump ahead never makes a stream
   * that ended at once read as one that lasted.
   */
  protected async streamLoop(h: MCPStreamHandlers): Promise<void> {
    const { minMs: min, maxMs: max, stableMs } = this.opts.listenBackoff ?? { minMs: LISTEN_RETRY_MS, maxMs: LISTEN_RETRY_MAX_MS, stableMs: LISTEN_STABLE_MS };
    let wait = min;
    // The server's `retry` holds until it names another.
    let retry: number | undefined;
    while (!this.closed) {
      let openedAt: number | null = null;
      let stop: boolean;
      try {
        const extra: Record<string, string> = { Accept: "text/event-stream" };
        if (this.lastEventId !== undefined) extra["Last-Event-ID"] = this.lastEventId;
        const r = await this.fetch("GET", undefined, extra, { idleTimeoutMs: this.opts.listenIdleMs ?? LISTEN_IDLE_MS });
        const type = (r.headers.get("content-type") ?? "").toLowerCase();
        if (!r.ok || !type.startsWith("text/event-stream") || !r.body) {
          stop = await h.refused(r);
        } else {
          openedAt = performance.now();
          for await (const event of readSseEvents(r.body as unknown as ReadableStream<Uint8Array>)) {
            this.lastEventId = sendableEventId(event.id);
            retry = event.retry ?? retry;
            h.event(event);
          }
          stop = this.closed || h.ended(undefined);
        }
      } catch (e) {
        if (this.closed) return;
        stop = h.ended(e);
      }
      if (stop || this.closed) return;
      const lasted = openedAt !== null && performance.now() - openedAt >= stableMs;
      if (lasted) wait = min;
      await this.sleep(Math.max(wait, Math.min(Math.max(retry ?? 0, min), max)));
      if (!lasted) wait = Math.min(wait * 2, max);
    }
  }

  /**
   * The server ended the session (Streamable HTTP's 404) or the stream it
   * lived on (HTTP+SSE): one fresh initialize, asked with `ask`, and
   * initialized, sent with `tell`. Any failure in it (a request that cannot
   * reach the server, an HTTP error, an unreadable or refused answer, an
   * unsupported version) ends the transport: every pending request fails,
   * the row shows the server not connected, and a reconnect starts clean.
   * Nothing is left half-open with no session to send on. Throws this
   * client's own words; the server's are never quoted.
   */
  protected async handshakeAgain(
    ask: (message: MCPJsonRpcMessage) => Promise<MCPJsonRpcMessage | null>, tell: (message: MCPJsonRpcMessage) => Promise<void>,
  ): Promise<void> {
    const name = this.opts.serverName;
    const init = this.initializeMessage;
    if (!init) throw this.fatal(`MCP server ${name} ended a session this client never began`);
    logger.info(`[mcp:${name}] Session ended by the server; starting a new one`);
    try {
      const answer = await ask({ ...init, id: `lax-reinitialize-${Date.now()}` });
      if (!answer) throw new MCPRequestFailed("it did not answer the new initialize");
      if (answer.error) throw new MCPRequestFailed("it answered the new initialize with an error");
      const version = negotiatedProtocolVersion((answer.result as { protocolVersion?: unknown } | undefined)?.protocolVersion);
      if (version === null) throw new MCPRequestFailed("it restarted on a protocol version this client does not support");
      this.protocolVersion = version;
      await tell({ jsonrpc: "2.0", method: "notifications/initialized" });
    } catch (e) {
      // Closed meanwhile (disconnected): nothing to end, and nobody waits on the reason.
      throw this.closed ? e : this.fatal(`MCP server ${name} ended the session and would not start a new one: ${this.mask(e)}`, e);
    }
  }

  protected sleep(ms: number): Promise<void> {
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

  private resolveHeaders(peerToken: string | null = null): { headers: Record<string, string>; approvedSecretValues: string[] } {
    const resolved = resolveRemoteHeadersForSend(this.opts.headers, this.opts.url);
    // Longest first, so a whole value is masked before a word inside it. A sign-in's tokens, and a paired machine's, are masked too.
    this.secretValues = [...resolved.approvedSecretValues, ...resolved.literalValues, ...(this.opts.auth?.secretValues() ?? []), ...(peerToken ? [peerToken] : [])]
      .sort((a, b) => b.length - a.length);
    return resolved;
  }

  /**
   * One request through the guarded fetch: to the address, or to `url` on its
   * origin (the HTTP+SSE message endpoint), with the sign-in's bearer token
   * when there is one. A 401 gets at most one retry, with a renewed token;
   * past that, a server that needs the user to sign in fails McpNeedsSignIn.
   */
  protected async fetch(
    method: string, body: string | undefined, extra: Record<string, string>,
    opts: { url?: string; timeoutMs?: number; idleTimeoutMs?: number; ownSignal?: boolean } = {}, retried = false,
  ): Promise<UndiciResponse> {
    // A paired machine has no sign-in (remote-config.ts refuses one): its bearer is the token pairing kept.
    const bearer = this.peerBearer() ?? (await this.opts.auth?.bearer()) ?? null;
    // After the bearer, so a token renewed for this very request is in the mask set its answer is relayed through.
    const { headers: auth, approvedSecretValues } = this.resolveHeaders(this.opts.peerPin ? bearer : null);
    const headers: Record<string, string> = { ...auth, ...extra, ...this.requestHeaders(), ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) };
    const target = opts.url ?? this.opts.url;
    let r: UndiciResponse;
    try {
      r = await canonicalFetch(target, {
        method, body, headers,
        timeoutMs: opts.timeoutMs ?? REQUEST_TIMEOUT_MS,
        idleTimeoutMs: opts.idleTimeoutMs ?? (method === "POST" ? REQUEST_TIMEOUT_MS : undefined),
        signal: opts.ownSignal ? undefined : this.abort.signal,
        operatorLocalService: this.opts.origin === "operator" ? this.opts.url : undefined,
        // Its configured origin may be a device on the local network, as the user approved it.
        allowPrivateOrigin: privateOriginGrant(this.opts),
        // A paired machine answers on its address only with the certificate it was paired with, checked before a byte is sent.
        ...(this.opts.peerPin ? { pinnedOrigin: { url: this.opts.url, pin: this.opts.peerPin } } : {}),
        // Never the bearer: it travels in a header the send judge does not read, and an approved value is cut from what it does read.
        approvedSecretValues,
        // Neither the session nor any header (the bearer token included) follows a request off its origin.
        beforeCrossOriginRedirect: () => { throw new Error(REDIRECT_OFF_ORIGIN_REFUSED); },
      });
    } catch (e) {
      throw this.redirectRefusal(e);
    }
    const signIn = this.opts.auth;
    // A session's closing DELETE never starts a renewal, nor says anything about the sign-in.
    if (!signIn || method === "DELETE") return r;
    if (r.status !== 401) { if (r.ok) signIn.answered(bearer); return r; }
    // A retry's 401 is still told (a renewed token refused at once counts against the renewal), but never renews again.
    const renewed = await signIn.unauthorized(bearer, parseBearerChallenge(r.headers.get("www-authenticate")), !retried) && !retried;
    if (renewed) { await r.body?.cancel(); return this.fetch(method, body, extra, opts, true); }
    if (signIn.needsSignIn) { await r.body?.cancel(); throw new McpNeedsSignIn(this.opts.serverName); }
    if (signIn.renewalPaused) {
      await r.body?.cancel();
      const why = signIn.renewalNotice ?? "try again in a few minutes";
      throw new MCPRequestFailed(`MCP server ${this.opts.serverName}'s sign-in could not be renewed just now: ${why}`);
    }
    return r;
  }

  /**
   * A refusal of an address the server chose (a redirect hop, the HTTP+SSE
   * message endpoint), in this client's words: the guarded fetch names the
   * target it refused, and the server chose that target, so the refusal is
   * reworded rather than quoted. A refusal of the address the user added
   * names it, and stands.
   */
  private redirectRefusal(e: unknown): unknown {
    if (!(e instanceof EgressRedirectBlocked) || e.blockedUrl === this.opts.url) return e;
    let sameOrigin = false;
    try { sameOrigin = new URL(e.blockedUrl).origin === new URL(this.opts.url).origin; } catch { /* not a URL: another origin */ }
    if (sameOrigin && this.serverChosenUrl() === e.blockedUrl) return new Error(SERVER_CHOSEN_REFUSED);
    return new Error(sameOrigin ? REDIRECT_ON_ORIGIN_REFUSED : REDIRECT_OFF_ORIGIN_REFUSED);
  }

  /** An address on the origin that the server named and this transport sends to (HTTP+SSE's endpoint), if any. */
  protected serverChosenUrl(): string | null { return null; }

  /**
   * Hands one of the server's messages on, whole, with every header secret,
   * literal header value and URL credential it echoes masked: a result (a
   * tool listing, a tool's output), an error, a notification. Nothing past
   * this point sees the server's text unmasked.
   */
  protected relay(message: MCPJsonRpcMessage): void {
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

  protected async httpError(r: UndiciResponse): Promise<string> {
    const text = await readCappedText(r.body as unknown as ReadableStream<Uint8Array> | null, 4096).catch(() => "");
    const name = this.opts.serverName;
    if (r.status === 401 && this.opts.peerPin) return `Agent X ${name} no longer accepts this machine's key (its owner may have removed this machine there): pair the two machines again in Settings`;
    if (r.status === 401 || r.status === 403) return `MCP server ${name} refused the request (HTTP ${r.status}): check its credentials`;
    const wait = r.status === 429 || r.status === 503 ? parseRetryAfter({ status: r.status, headers: r.headers as unknown as HeaderSource, message: text }) : undefined;
    const retry = wait !== undefined ? `; try again in ${Math.ceil(wait / 1000)}s` : "";
    return `MCP server ${name} answered HTTP ${r.status}${retry}`;
  }

  /** A failure as this client says it: its own words, or what it was doing when the server could not be reached. */
  protected failureText(e: unknown): string {
    const name = this.opts.serverName;
    return e instanceof MCPRequestFailed ? e.message
      : e instanceof McpSecretNeedsApproval ? `MCP server ${name} ${e.message}`
        : e instanceof ReplyTooLarge ? `MCP server ${name}: ${e.message}`
          : `MCP server ${name} could not be reached: ${this.mask(e)}`;
  }

  /**
   * One message failed to go out. A request's id gets a JSON-RPC error (an
   * MCPRequestFailed keeps its class, so the connect can read an
   * MCPInitializeRefused). A notification's failure is only logged, and so
   * is an answer to the server's own request: its id is the server's, and
   * may be the same as one of this client's pending requests, which it must
   * not fail. A fatal failure has already closed the transport.
   */
  private failed(message: MCPJsonRpcMessage, e: unknown): void {
    if (this.closed) return;
    const text = this.failureText(e);
    if (message.method === undefined) { this.replyFailedLog.note(`An answer to the server's request did not go out: ${text}`); return; }
    if (message.id === undefined || message.id === null) { logger.warn(`[mcp:${this.opts.serverName}] ${this.mask(text)}`); return; }
    if (e instanceof MCPRequestFailed) e.message = this.mask(text);
    this.onRequestFailed?.(message.id, e instanceof MCPRequestFailed ? e : this.failure(text, e));
  }

  /** The error saying `text`, masked; `cause` is the failure it tells of, whose class says when the server's certificate is quoted. */
  private failure(text: string, cause: unknown): Error {
    const quoted = cause instanceof Error && quotesCertificateNames(toldError(cause));
    return quoted ? new MCPCertificateMismatch(this.mask(text)) : new Error(this.mask(text));
  }

  /** Ends the transport for good: every pending request fails with this, `cause` being the failure `text` tells of. */
  protected fatal(text: string, cause?: unknown): Error {
    const error = this.failure(text, cause);
    if (!this.closed) {
      this.close();
      this.onClose?.(error);
    }
    return error;
  }

  /** Error text with every header secret's value and any URL credential masked. */
  protected mask(e: unknown): string {
    let text = e instanceof Error ? toldError(e).message : String(e);
    for (const value of this.secretValues) if (value) text = text.split(value).join("••••");
    return redactCredentials(text);
  }
}

/** A reply's Content-Type as an error may name it: the server wrote the header, so only a plain media type's shape is quoted. */
export function describeMcpMediaType(contentType: string): string {
  const media = contentType.split(";")[0].trim();
  return !contentType ? "no content type" : MEDIA_TYPE_RE.test(media) ? media : "an unrecognized content type";
}

/** The error whose message is told: `e`, or the cause undici hides behind "fetch failed". */
function toldError(e: Error): Error {
  const cause = (e as { cause?: unknown }).cause;
  return cause instanceof Error && cause.message && e.message === "fetch failed" ? cause : e;
}

/** An event id as Last-Event-ID may carry it: one undici cannot send in a header, or a huge one, is dropped rather than kept. */
export function sendableEventId(id: string | undefined): string | undefined {
  return id !== undefined && EVENT_ID_RE.test(id) ? id : undefined;
}

/** One JSON-RPC message or a batch of them; text that is not JSON carries none. */
export function parseMcpMessages(text: string): MCPJsonRpcMessage[] {
  if (!text.trim()) return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list.filter((m): m is MCPJsonRpcMessage => !!m && typeof m === "object");
  } catch {
    return [];
  }
}
