// HttpTunnelBridge — serves the phone's REST calls (app list, sessions, app state, model
// list) over the broker peer's `http` data channel instead of the tailnet HTTP bind.
//
// The phone frames an HTTP request; this bridge proxies it to the desktop's OWN loopback
// server (127.0.0.1:port) and frames the response back. It enforces the device-path
// allowlist (deviceRequestTarget) — so the broker phone gets a NARROW scope, NOT operator
// access. The loopback request carries the operator token only to satisfy local auth; the
// allowlist is the security boundary (see device-paths.ts).
//
// The frames, the body cap and the chunking that fits a large response under the data
// channel's per-message cap are the shared agentxos contract (vendor/tunnel.ts).
//
// Pure over an injected loopback resolver + fetch so it unit-tests with fakes.

import type { ControlTransport } from "../screen-stream/peer.js";
import { deviceRequestTarget } from "./device-paths.js";
import { deriveFilesLinkCapability } from "../server/agent-file-links.js";
import { ChunkAssembler, MAX_CHUNK_CHARS, TUNNEL_MAX_BODY_BYTES, parseTunnelOutbound, parseTunnelRequest, splitFramed } from "./vendor/protocol.js";
import type { TunnelRequest, TunnelResponse } from "./vendor/protocol.js";
import { PHONE_TUNNEL_HEADER } from "./phone-tunnel-marker.js";
import { createLogger } from "../logger.js";

const logger = createLogger("broker-transport.http-tunnel");

/** Response headers that limit what a page may do (where it may connect, which
 *  device features it may use, what it leaks in Referer). The desktop serves an
 *  agent-built app and the document view with them; the phone's WebView only
 *  obeys them if the tunnel carries them, so they ride along with content-type. */
const SAFETY_HEADERS = ["content-security-policy", "permissions-policy", "referrer-policy", "x-content-type-options"] as const;
/** A piece of a file (a video played as it arrives, server/byte-range.ts): the player
 *  reads which bytes it got, and whether it may ask for more, from these. */
const RANGE_HEADERS = ["content-range", "accept-ranges"] as const;
/** What lets the phone keep an app's files and ask only whether they changed: it sends the
 *  tag back as If-None-Match and gets a 304 (server/tagged-response.ts). Last-Modified and
 *  Expires stay out: with one of those and no Cache-Control a WebView may show its copy
 *  without asking. For apps alone: an upload or a picture of an agent is served to the
 *  desktop's own page as good for a year, and would stay on a phone that long. */
const CACHE_HEADERS = ["etag", "cache-control", "vary"] as const;

function forwardedHeadersOf(headers: Headers, target: URL): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of [...SAFETY_HEADERS, ...RANGE_HEADERS, ...(target.pathname.startsWith("/apps/") ? CACHE_HEADERS : [])]) {
    const value = headers.get(name);
    if (value !== null) out[name] = value;
  }
  return out;
}

/** Content-types served as utf8 text; everything else is base64-framed as binary. Covers
 *  the document + the asset kinds an agent-built app references (CSS/JS/SVG/JSON). */
function isTextContentType(contentType: string): boolean {
  const ct = contentType.toLowerCase();
  return (
    ct.startsWith("text/") ||
    ct.includes("json") ||
    ct.includes("javascript") ||
    // Real XML types only ("application/xml", "…+xml"). A bare includes("xml")
    // also matched application/vnd.openXMLformats (docx/xlsx/pptx) and decoded
    // Office binaries as lossy UTF-8 text — corrupt on arrival.
    ct.includes("/xml") ||
    ct.includes("+xml") ||
    ct.includes("svg") ||
    ct.includes("ecmascript") ||
    ct.includes("x-www-form-urlencoded")
  );
}

/** The headers sent on: the phone's own, less any that say who is asking. Those
 *  are the bridge's to say, so the phone's copies are dropped rather than
 *  overwritten: fetch joins two spellings of one name into one value. */
function loopbackHeaders(sent: Record<string, string> | undefined, token: string): Record<string, string> {
  const own = Object.entries(sent ?? {}).filter(([name]) => !/^(?:x-lax-.*|authorization)$/i.test(name));
  return { ...Object.fromEntries(own), Authorization: `Bearer ${token}`, [PHONE_TUNNEL_HEADER]: "1" };
}

export interface HttpTunnelDeps {
  /** The loopback origin (http://127.0.0.1:port) + operator token, read fresh per request
   *  (so a token regeneration is picked up). */
  loopback: () => { origin: string; token: string };
  /** Injectable fetch — defaults to the global (Node 24). */
  fetchImpl?: typeof fetch;
}

/** The http seam the dialer wires the peer's `http` channel into. HttpTunnelBridge is the
 *  real impl; NullHttpChannel drops it (chat/screen-only build, or tests). */
export interface HttpChannel {
  attach(transport: ControlTransport): void;
  close(): void;
}

export class HttpTunnelBridge implements HttpChannel {
  private transport: ControlTransport | null = null;
  private closed = false;
  /** Joins a request the phone sent in chunks (one too big for one message). */
  private joiner = new ChunkAssembler();
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly deps: HttpTunnelDeps) {
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  attach(transport: ControlTransport): void {
    if (this.closed) return;
    this.transport = transport; // re-attachable across peer rebuilds (replaces the prior)
    // A new channel may be a different phone build: no half-joined request carries over.
    this.joiner = new ChunkAssembler();
    transport.onMessage((text) => void this.handle(text));
    transport.onClose(() => {
      if (this.transport === transport) this.transport = null; // ignore a stale channel's late close
    });
  }

  close(): void {
    this.closed = true;
    this.transport = null;
    this.joiner.clear();
  }

  /** The request a message completes: itself, or the last chunk of a split one
   *  (null until then, and for anything that is not a request). */
  private requestOf(text: string): TunnelRequest | null {
    const frame = parseTunnelOutbound(JSON.parse(text));
    if (frame === null || frame.t === "req") return frame;
    // A split request is held to the same cap as any body (JSON-escaped, so twice it).
    if (frame.n * MAX_CHUNK_CHARS > 2 * TUNNEL_MAX_BODY_BYTES) return null;
    const joined = this.joiner.accept(frame);
    return joined === null ? null : parseTunnelRequest(JSON.parse(joined));
  }

  private async handle(text: string): Promise<void> {
    if (this.closed || !this.transport) return;
    let req: TunnelRequest | null;
    try {
      req = this.requestOf(text);
    } catch {
      return; // non-JSON noise
    }
    if (req === null) return; // not a request, or not all of one yet — ignore
    // Every response says this desktop joins a request sent in chunks, so the
    // phone splits one too big for one message (vendor/tunnel.ts).
    const res: TunnelResponse = { ...(await this.proxy(req)), joinsChunks: true };
    if (!this.closed && this.transport) {
      // Only chunk for a phone that advertised reassembly support (req.chunked);
      // otherwise send the whole frame as before — backward-compatible.
      const payload = JSON.stringify(res);
      if (req.chunked) for (const message of splitFramed(res.id, payload)) this.transport.send(message);
      else this.transport.send(payload);
    }
  }

  private async proxy(req: TunnelRequest): Promise<TunnelResponse> {
    // Enforce the device scope: the broker phone reaches ONLY what a tailnet device could.
    const { origin, token } = this.deps.loopback();
    const target = deviceRequestTarget(origin, req.method, req.path);
    if (target === null) {
      return { t: "res", id: req.id, status: 403, body: "forbidden" };
    }
    // A workspace file answers to the files-link capability, not the bearer
    // token: the UI origin's /files redirect checks `ft` and hands the request to
    // the agent origin with a one-file signature (server/agent-origin.ts), and
    // fetch follows it. The phone never holds the capability; the bridge adds it.
    if (target.pathname.startsWith("/files/")) target.searchParams.set("ft", deriveFilesLinkCapability(token));
    try {
      const r = await this.fetchImpl(target.href, {
        method: req.method,
        // The marker is how a route knows the phone is asking: what it may change
        // on an agent (agents/phone-changes.ts), and the live-reload poller the
        // /apps proxy adds (the phone can't use Vite's HMR websocket).
        headers: loopbackHeaders(req.headers, token),
        ...(req.body !== undefined ? { body: req.body } : {}),
      });
      // "Not modified": no body, and no type of its own to make one up for.
      if (r.status === 304) {
        const type = r.headers.get("content-type");
        return { t: "res", id: req.id, status: 304, headers: { ...(type ? { "content-type": type } : {}), ...forwardedHeadersOf(r.headers, target) }, body: "" };
      }
      const contentType = r.headers.get("content-type") ?? "application/json";
      const headers = { "content-type": contentType, ...forwardedHeadersOf(r.headers, target) };
      if (isTextContentType(contentType)) {
        const text = await r.text();
        // Oversize is an ERROR, not a truncation: a sliced body parses as a
        // corrupt payload with a 200 status, which is strictly worse than a
        // clean failure the phone can surface ("file too large").
        if (text.length > TUNNEL_MAX_BODY_BYTES) {
          return { t: "res", id: req.id, status: 413, body: `response too large for the tunnel (${text.length} bytes, limit ${TUNNEL_MAX_BODY_BYTES})` };
        }
        return { t: "res", id: req.id, status: r.status, headers, body: text };
      }
      // Binary asset (image/font/document): base64-frame it so it survives the
      // JSON wire. Same oversize rule — a truncated xlsx is a corrupt xlsx.
      const bytes = Buffer.from(await r.arrayBuffer());
      if (bytes.length > TUNNEL_MAX_BODY_BYTES) {
        return { t: "res", id: req.id, status: 413, body: `response too large for the tunnel (${bytes.length} bytes, limit ${TUNNEL_MAX_BODY_BYTES})` };
      }
      return {
        t: "res",
        id: req.id,
        status: r.status,
        headers,
        enc: "base64",
        body: bytes.toString("base64"),
      };
    } catch (e) {
      logger.warn(`[broker-transport] http tunnel proxy failed: ${(e as Error).message}`);
      return { t: "res", id: req.id, status: 502, body: "tunnel proxy failed" };
    }
  }
}

/** Inert HttpChannel: REST is not tunneled (chat/screen-only build / tests). */
export class NullHttpChannel implements HttpChannel {
  attach(_transport: ControlTransport): void {
    /* not tunneled */
  }
  close(): void {
    /* nothing to tear down */
  }
}
