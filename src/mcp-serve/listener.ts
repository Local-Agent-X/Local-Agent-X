// The serve listener: this machine's agent as an MCP server, over Streamable
// HTTP on a port of its own. It serves `/mcp`: POST carries one JSON-RPC
// message, GET is 405 (no server-sent stream), DELETE ends the session. The
// only other paths, the two ways onto the approved list before a token exists,
// are serve-enrollment.ts's: `/pair` on the home network's listener (another
// Agent X pairing, 404 unless the owner opened a pairing window) and
// `/connect` on this computer's (an app asking the owner). Every other path is
// 404, the UI server's `/api` included, and the UI server never answers `/mcp`.
//
// Two listeners share the handler (serve-reach.ts): this computer's, on
// 127.0.0.1 over plain HTTP, and, when the owner turned the home network on in
// Settings, the home network's, over TLS only, on a port of its own.
//
// Before a message is read, a request must:
//   - come from an address its listener answers: loopback, or for the home
//     network listener, this computer or a home network address on both ends;
//   - carry no Origin header: no web page is a caller, so a browser's request
//     (a DNS-rebinding page included) is refused whatever else it holds;
//   - name this listener in its Host header;
//   - find serving on, at this listener's port, in the setting read for that
//     request (for the home network listener, the home network switch on
//     too): turning serving or the home network off (or moving a port) takes
//     effect at once, not at the next start;
//   - present an approved peer's token (peer-auth.ts). A valid one is served;
//     a wrong or missing one feeds the listener's own flood guard, which
//     answers 429 while its source is locked out;
//   - fit the body cap.
// Once the body has arrived, which can take until the request timeout, the
// setting is read again: a peer revoked, or serving turned off, while it
// arrived is refused there, and the turn an `ask` starts checks once more
// right before it opens (peer-turn.ts startPeerTurn).
// A session id is issued at initialize and bound to the peer whose token
// opened it: the same id with another peer's token is an unknown session.
//
// A tool call runs with the peer that made it (`tools`, served-tools.ts). A
// call whose caller sent a progress token and accepts an event stream is
// answered as one that reports every PEER_PROGRESS_EVERY_MS (peer-tasks.ts)
// that it is still running, as a count and never as text, then carries the
// result; any other call is answered as one JSON body when it ends.
//
// Off by default. startMcpServing starts it at boot, after the security
// kernel, when the user turned serving on, and never on a port of the app's
// own; the port is withheld from every agent path, configured and bound
// (security/layer/mcp-serve-port.ts, read by security-config.ts
// reservedLoopbackPorts).
import { createServer, type IncomingMessage, type Server, type ServerOptions, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";

import { createLogger } from "../logger.js";
import { getLaxDir } from "../lax-data-dir.js";
import { addMcpServeBoundPort, removeMcpServeBoundPort } from "../security/layer/mcp-serve-port.js";
import type { MCPJsonRpcMessage } from "../mcp-client/types.js";
import { serveCertificate, type ServeCertificate } from "./cert.js";
import { type McpServeConfig, peerServing, readMcpServeConfig, serveLanPort, servingAt, type ServePeer } from "./config.js";
import { authenticatePeer, isPeerTokenShaped, peerReachesFrom, ServeFloodGuard } from "./peer-auth.js";
import {
  handleServeMessage, isRpcMessage, malformedMessageAnswer, toolCallReply, type RpcAnswer, type RpcSessionState, type ServedToolCall, type ServedToolRunner,
} from "./rpc-server.js";
import { createHomeNetworkServer, HOME_NETWORK_BIND_HOSTS, HOME_NETWORK_REACH, LOOPBACK_REACH, type ServeReach } from "./serve-reach.js";
import { answerEnrollment, enrollmentAnswering, ENROLLMENT_BODY_CAP_BYTES, isEnrollmentPath } from "./serve-enrollment.js";

const logger = createLogger("mcp-serve");

/** The address this computer's listener binds. */
const SERVE_HOST = "127.0.0.1";
/** The largest request body read; a longer one is refused unread. */
export const SERVE_BODY_CAP_BYTES = 128 * 1024;
/** Sessions one peer may hold open; opening another ends its oldest. */
export const MAX_SESSIONS_PER_PEER = 8;
/** A session unused this long is forgotten. */
const SESSION_IDLE_MS = 60 * 60_000;

interface ServeSession { peerId: string; state: RpcSessionState; lastUsed: number }

export interface McpServeListenerOptions {
  port: number;
  /** Where the setting and the approved peers are read from, on every request (default: the data dir). */
  dataDir?: string;
  floodGuard?: ServeFloodGuard;
  /** Runs the served tools for the peer that called them. */
  tools: ServedToolRunner;
  /** This machine's certificate: given, the listener is the home network's,
   *  over TLS, on every address; absent, this computer's, plain, on 127.0.0.1. */
  tls?: ServeCertificate;
}

export interface McpServeListener {
  /** The address the socket is bound to, as the OS reports it. */
  readonly address: string;
  readonly port: number;
  close(): Promise<void>;
}

class RequestRefused extends Error {
  constructor(readonly status: number, message: string, readonly headers: Record<string, string> = {}) { super(message); }
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = body === undefined ? "" : JSON.stringify(body);
  res.writeHead(status, { ...(text ? { "Content-Type": "application/json" } : {}), "Cache-Control": "no-store", ...headers });
  res.end(text);
}

/** The body, or a 413 once it passes `cap`. */
async function readCappedBody(req: IncomingMessage, cap = SERVE_BODY_CAP_BYTES): Promise<string> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > cap) throw new RequestRefused(413, "Request body too large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > cap) throw new RequestRefused(413, "Request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

/** Whether the caller's Accept header takes an event stream (`text/event-stream`, or any type). */
function acceptsEventStream(req: IncomingMessage): boolean {
  return (req.headers.accept ?? "").split(",").some((part) => {
    const type = part.split(";")[0].trim().toLowerCase();
    return type === "text/event-stream" || type === "text/*" || type === "*/*";
  });
}

function pathOf(req: IncomingMessage): string {
  return (req.url ?? "").split("?")[0];
}

function bearerOf(req: IncomingMessage): string {
  const header = req.headers.authorization ?? "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

class ServeHandler {
  private readonly sessions = new Map<string, ServeSession>();

  constructor(
    private readonly port: () => number, private readonly dataDir: string, private readonly guard: ServeFloodGuard, private readonly tools: ServedToolRunner,
    private readonly reach: ServeReach, private readonly pin?: string,
  ) {}

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (isEnrollmentPath(pathOf(req))) return await this.enroll(req, res);
      const peer = this.admit(req);
      if (req.method === "DELETE") return this.endSession(req, res, peer);
      await this.post(req, res, peer);
    } catch (e) {
      if (!(e instanceof RequestRefused)) logger.warn(`[mcp-serve] request failed: ${(e as Error).message}`);
      const refused = e instanceof RequestRefused ? e : new RequestRefused(500, "Internal error");
      if (res.headersSent) { res.end(); return; }
      send(res, refused.status, { error: refused.message }, { Connection: "close", ...refused.headers });
    }
  }

  /** The checks every request passes before anything it carries is read: its
   *  source, no Origin, its Host, the flood guard (`guard`: for a request with
   *  no token, for every request, or for none), and serving on at this
   *  listener. The setting as read, and the token. */
  private reachable(req: IncomingMessage, guard: "tokenless" | "always" | "never" = "tokenless"): { config: McpServeConfig; token: string } {
    const source = req.socket.remoteAddress ?? "";
    if (!this.reach.admits(req.socket)) throw new RequestRefused(403, this.reach.elsewhere);
    if (req.headers.origin !== undefined) throw new RequestRefused(403, "Requests from a web page are not served");
    const port = this.port();
    if (!this.reach.namesListener(req.headers.host, port)) throw new RequestRefused(421, "Misdirected request");
    // A request with nothing that could be a token is never served: while
    // its source is locked out it is answered before the setting is read.
    const token = bearerOf(req);
    if (guard === "always" || (guard === "tokenless" && !isPeerTokenShaped(token))) this.refuseIfLockedOut(source);
    const config = readMcpServeConfig(this.dataDir);
    if (!servingAt(config, { network: this.reach.network, port })) throw new RequestRefused(503, "Serving is off");
    return { config, token };
  }

  /** Every check before a message is read; the approved peer, or a refusal. */
  private admit(req: IncomingMessage): ServePeer {
    const source = req.socket.remoteAddress ?? "";
    const { config, token } = this.reachable(req);
    if (pathOf(req) !== "/mcp") throw new RequestRefused(404, "Not found");
    if (req.method !== "POST" && req.method !== "DELETE") throw new RequestRefused(405, "Method not allowed", { Allow: "POST, DELETE" });
    const peer = authenticatePeer(token, config.peers);
    if (peer && peerReachesFrom(peer, source)) return peer;
    this.refuseIfLockedOut(source);
    this.guard.recordFailure(source);
    throw new RequestRefused(401, "Unauthorized", { "WWW-Authenticate": "Bearer" });
  }

  /** A 429 while `source` is locked out for wrong or missing tokens. */
  private refuseIfLockedOut(source: string): void {
    const locked = this.guard.lockedFor(source);
    if (locked > 0) throw new RequestRefused(429, "Too many failed attempts", { "Retry-After": String(Math.ceil(locked / 1000)) });
  }

  /** Pairing (`/pair`) or an app's request (`/connect`), which come before a
   *  token: the same checks first, then serve-enrollment.ts answers. On the
   *  home network the flood guard applies whatever the request carries (a
   *  made-up bearer included: nothing here reads one), and a refused message
   *  counts against its source like a wrong token. On this computer's
   *  listener neither: every app shares 127.0.0.1, and the request caps
   *  bound `/connect`. A path with nothing to answer here (no window open
   *  for `/pair`) is 404 before the body is read. */
  private async enroll(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const source = req.socket.remoteAddress ?? "";
    const home = this.reach.network === "home-network";
    this.reachable(req, home ? "always" : "never");
    if (req.method !== "POST") throw new RequestRefused(405, "Method not allowed", { Allow: "POST" });
    const refused = () => { if (home) this.guard.recordFailure(source); return new RequestRefused(404, "Not found"); };
    const at = { network: this.reach.network, pin: this.pin, dataDir: this.dataDir };
    if (!enrollmentAnswering(pathOf(req), at)) throw refused();
    let body: unknown = null;
    try { body = JSON.parse(await readCappedBody(req, ENROLLMENT_BODY_CAP_BYTES)); } catch (e) { if (e instanceof RequestRefused) throw e; }
    const answer = answerEnrollment(pathOf(req), body, at);
    if (!answer) throw refused();
    if (home && (answer.status === 403 || answer.status === 404)) this.guard.recordFailure(source);
    send(res, answer.status, answer.body);
  }

  /** The session a request names, when it is live and this peer's. Another peer's is as unknown as a made-up one. */
  private sessionFor(req: IncomingMessage, peer: ServePeer): ServeSession {
    const id = req.headers["mcp-session-id"];
    if (typeof id !== "string" || !id) throw new RequestRefused(400, "Missing session id");
    const session = this.sessions.get(id);
    if (!session || session.peerId !== peer.id || Date.now() - session.lastUsed > SESSION_IDLE_MS) throw new RequestRefused(404, "Session not found");
    session.lastUsed = Date.now();
    return session;
  }

  private endSession(req: IncomingMessage, res: ServerResponse, peer: ServePeer): void {
    this.sessionFor(req, peer);
    this.sessions.delete(req.headers["mcp-session-id"] as string);
    send(res, 200, undefined);
  }

  /** The setting, read now, still serves `peer` here; or a refusal. The
   *  token was valid when the request was admitted, so a revoked one does
   *  not count against its source's flood guard. */
  private stillServes(peer: ServePeer): RequestRefused | null {
    const serving = peerServing(readMcpServeConfig(this.dataDir), { network: this.reach.network, port: this.port() }, peer);
    if (serving === "off") return new RequestRefused(503, "Serving is off");
    if (serving === "revoked") return new RequestRefused(401, "Unauthorized", { "WWW-Authenticate": "Bearer" });
    return null;
  }

  private async post(req: IncomingMessage, res: ServerResponse, peer: ServePeer): Promise<void> {
    const raw = await readCappedBody(req);
    // The body can take until the request timeout to arrive: a revoke, or
    // serving turned off, while it did is answered here, before anything runs.
    const refusal = this.stillServes(peer);
    if (refusal) throw refusal;
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return this.answer(res, malformedMessageAnswer(false), 400); }
    if (!isRpcMessage(parsed)) return this.answer(res, malformedMessageAnswer(true), 400);
    const message: MCPJsonRpcMessage = parsed;
    if (message.method === "initialize") return this.initialize(res, message, peer);
    const session = this.sessionFor(req, peer);
    const version = req.headers["mcp-protocol-version"];
    if (version !== undefined && version !== session.state.protocolVersion) throw new RequestRefused(400, "Unsupported protocol version");
    const answer = handleServeMessage(message, session.state, peer.access);
    if (answer.call) return this.runTool(res, answer.call, peer, acceptsEventStream(req));
    this.answer(res, answer, 200);
  }

  /** Runs a tool call for `peer` and answers it: as an event stream that
   *  reports progress when the caller sent a progress token and accepts a
   *  stream, otherwise as one JSON body. */
  private async runTool(res: ServerResponse, call: ServedToolCall, peer: ServePeer, streams: boolean): Promise<void> {
    const stillServed = () => this.stillServes(peer) === null;
    const marked = call.privateRequest ? { privateRequest: true as const } : {};
    const token = call.progressToken;
    if (token === undefined || !streams) return send(res, 200, toolCallReply(call.id, await this.tools(peer, call.name, call.args, { stillServed, ...marked })));
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    const event = (message: unknown) => { if (!res.writableEnded && !res.destroyed) res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`); };
    const progress = (count: number) => event({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: count } });
    try {
      event(toolCallReply(call.id, await this.tools(peer, call.name, call.args, { stillServed, progress, ...marked })));
    } finally {
      res.end();
    }
  }

  private initialize(res: ServerResponse, message: MCPJsonRpcMessage, peer: ServePeer): void {
    const state: RpcSessionState = { protocolVersion: null };
    const answer = handleServeMessage(message, state, peer.access);
    if (message.id === undefined || message.id === null) return this.answer(res, answer, 200);
    const id = randomBytes(24).toString("base64url");
    this.openSession(id, peer.id, state);
    this.answer(res, answer, 200, { "Mcp-Session-Id": id });
  }

  private openSession(id: string, peerId: string, state: RpcSessionState): void {
    const now = Date.now();
    for (const [sid, s] of this.sessions) if (now - s.lastUsed > SESSION_IDLE_MS) this.sessions.delete(sid);
    const own = [...this.sessions.entries()].filter(([, s]) => s.peerId === peerId);
    for (const [sid] of own.slice(0, Math.max(0, own.length - MAX_SESSIONS_PER_PEER + 1))) this.sessions.delete(sid);
    this.sessions.set(id, { peerId, state, lastUsed: now });
  }

  /** Sends a message's answer; a tool call is answered by runTool instead. */
  private answer(res: ServerResponse, answer: RpcAnswer, status: number, headers: Record<string, string> = {}): void {
    if (!answer.reply) return send(res, 202, undefined, headers);
    send(res, status, answer.reply, headers);
  }
}

/** The serve listener's request handler: `port` is the bound one (the Host header and the setting must name it), `dataDir` where the setting and the approved peers are read, `reach` which callers it answers (this computer's, unless given), `pin` the certificate pin the home network's serves, which pairing covers. */
export function createServeRequestHandler(
  port: () => number, dataDir: string, guard: ServeFloodGuard, tools: ServedToolRunner, reach: ServeReach = LOOPBACK_REACH, pin?: string,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const handler = new ServeHandler(port, dataDir, guard, tools, reach, pin);
  return (req, res) => handler.handle(req, res);
}

// Node enforces both timeouts only when it sweeps its connections, every
// connectionsCheckingInterval (30 s by default): 5 s keeps a half-sent
// header block from holding a slot much past headersTimeout.
const SERVE_SERVER_OPTIONS: ServerOptions = { requestTimeout: 30_000, headersTimeout: 10_000, connectionsCheckingInterval: 5_000, maxHeaderSize: 16 * 1024 };

/** Codes a bind of `::` fails with where this machine has no IPv6; the next host is tried. */
const NO_IPV6_CODES = new Set(["EAFNOSUPPORT", "EADDRNOTAVAIL", "EINVAL"]);

/** Binds `server` at the first of `hosts` this machine can bind; the address the OS reports, or the last error. */
async function bindServe(server: Server, port: number, hosts: readonly string[]): Promise<AddressInfo> {
  for (let i = 0; ; i++) {
    try {
      return await new Promise<AddressInfo>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, hosts[i], () => { server.off("error", reject); resolve(server.address() as AddressInfo); });
      });
    } catch (e) {
      if (i + 1 >= hosts.length || !NO_IPV6_CODES.has((e as NodeJS.ErrnoException).code ?? "")) throw e;
    }
  }
}

/**
 * Binds a serve listener at `port` (0: any free port) and starts answering:
 * this computer's on 127.0.0.1, or, given this machine's certificate, the
 * home network's on every address over TLS (serve-reach.ts). While bound, its
 * port is withheld from every agent path (security/layer/mcp-serve-port.ts),
 * whatever the setting says.
 */
export async function startMcpServeListener(opts: McpServeListenerOptions): Promise<McpServeListener> {
  const server: Server = opts.tls ? createHomeNetworkServer(opts.tls, SERVE_SERVER_OPTIONS) : createServer(SERVE_SERVER_OPTIONS);
  server.maxConnections = 64;
  const port = () => (server.address() as AddressInfo | null)?.port ?? opts.port;
  const reach = opts.tls ? HOME_NETWORK_REACH : LOOPBACK_REACH;
  const handle = createServeRequestHandler(port, opts.dataDir ?? getLaxDir(), opts.floodGuard ?? new ServeFloodGuard(), opts.tools, reach, opts.tls?.pin);
  server.on("request", (req, res) => { void handle(req, res); });
  const bound = await bindServe(server, opts.port, opts.tls ? HOME_NETWORK_BIND_HOSTS : [SERVE_HOST]);
  addMcpServeBoundPort(bound.port);
  server.once("close", () => removeMcpServeBoundPort(bound.port));
  return {
    address: bound.address,
    port: bound.port,
    close: () => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }),
  };
}

export interface McpServingOptions {
  /** Ports of the app's own (the UI server's, the agent origins'), never taken by serving. */
  refusePorts: readonly number[];
  dataDir?: string;
  tools: ServedToolRunner;
}

/** What boot started: this computer's listener, and the home network's when the owner turned it on and it bound. */
export interface McpServing {
  loopback: McpServeListener;
  homeNetwork: McpServeListener | null;
  close(): Promise<void>;
}

/**
 * The home network listener, when the owner turned it on: on its own port,
 * never this computer's or one of the app's, and only over TLS. A certificate
 * that cannot be made or kept leaves the home network off: there is no home
 * network listener without TLS.
 */
export async function startHomeNetworkServing(config: McpServeConfig, opts: McpServingOptions, dataDir: string): Promise<McpServeListener | null> {
  const port = serveLanPort(config);
  if (port === config.port || opts.refusePorts.includes(port)) {
    logger.warn(`[mcp-serve] could not serve the home network on port ${port}: this computer's serving or the app itself uses it; pick another port`);
    return null;
  }
  try {
    const listener = await startMcpServeListener({ port, dataDir, tools: opts.tools, tls: serveCertificate(dataDir) });
    logger.info(`[mcp-serve] serving this machine's agent to the home network on port ${listener.port}, over TLS`);
    return listener;
  } catch (e) {
    logger.warn(`[mcp-serve] could not serve the home network on port ${port}: ${(e as Error).message}`);
    return null;
  }
}

/**
 * This computer's listener, at the setting's port, never one of the app's
 * own; null, with a warning, when it cannot bind. Never throws.
 */
export async function startLoopbackServing(config: McpServeConfig, opts: McpServingOptions, dataDir: string): Promise<McpServeListener | null> {
  if (opts.refusePorts.includes(config.port)) {
    logger.warn(`[mcp-serve] could not serve on port ${config.port}: the app itself uses it; pick another port for serving`);
    return null;
  }
  try {
    const loopback = await startMcpServeListener({ port: config.port, dataDir, tools: opts.tools });
    logger.info(`[mcp-serve] serving this machine's agent on ${SERVE_HOST}:${loopback.port}`);
    return loopback;
  } catch (e) {
    logger.warn(`[mcp-serve] could not serve on port ${config.port}: ${(e as Error).message}`);
    return null;
  }
}

/**
 * Boot: starts serving when the user turned it on, and never fails boot. A
 * port already in use, or one of the app's own (the UI server binds after
 * this, and losing its port would stop the app starting), is logged and
 * leaves serving off until the next start. The home network listener starts
 * only beside this computer's, and only when the owner turned it on.
 */
export async function startMcpServing(opts: McpServingOptions): Promise<McpServing | null> {
  const dataDir = opts.dataDir ?? getLaxDir();
  const config = readMcpServeConfig(dataDir);
  if (!config.enabled) return null;
  const loopback = await startLoopbackServing(config, opts, dataDir);
  if (!loopback) return null;
  const homeNetwork = config.homeNetwork ? await startHomeNetworkServing(config, opts, dataDir) : null;
  return { loopback, homeNetwork, close: async () => { await Promise.all([loopback.close(), homeNetwork?.close()]); } };
}
