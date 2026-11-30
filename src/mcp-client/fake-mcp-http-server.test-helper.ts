// An in-process MCP server speaking Streamable HTTP, for the transport's and
// the tool pin's tests: initialize (issuing a session id), tools/list,
// tools/call, 202 for notifications, a JSON or event-stream reply, an
// optional GET stream it can push on, and DELETE. Every request is recorded
// with its path and headers.
//
// With `legacySse` it speaks the older HTTP+SSE transport instead: a POST to
// its address is refused (405 unless `legacyPostStatus` says otherwise), a
// GET there opens an event stream whose first event names the message
// endpoint (`legacyEndpoint`), and a message POSTed there is answered 202,
// its reply written on that stream.
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import type { MCPJsonRpcMessage, MCPTool } from "./types.js";

/** The real clocks (timer and monotonic), kept before a test fakes them: the fake server answers in real time while a test moves the fake one. */
const realSetTimeout = globalThis.setTimeout;
const realNow = performance.now.bind(performance);

/** Waits `ms` of real time, whatever the fake clock says. */
export function realSleep(ms: number): Promise<void> {
  return new Promise(resolve => { realSetTimeout(resolve, ms); });
}

/** Retries `check` in real time until it passes, without moving a fake clock; past `ms`, throws its last failure. */
export async function realUntil(check: () => void, ms = 3_000): Promise<void> {
  const deadline = realNow() + ms;
  for (;;) {
    try { check(); return; } catch (e) { if (realNow() > deadline) throw e; }
    await realSleep(10);
  }
}

export interface SeenRequest {
  method: string;
  /** The request's path and query. */
  path: string;
  headers: IncomingHttpHeaders;
  body: MCPJsonRpcMessage | undefined;
}

export interface FakeMcpServerOptions {
  /** How a request is answered (default json). */
  reply?: "json" | "sse";
  /** The version initialize answers with (default: the one asked for). */
  protocolVersion?: string;
  /** Offer a GET stream (default: 405). */
  listen?: boolean;
  /** Speak the older HTTP+SSE transport instead of Streamable HTTP. */
  legacySse?: boolean;
  /** What a POST to the address is answered with in legacy mode (default 405). */
  legacyPostStatus?: number;
  /** Legacy mode behind a sign-in: a POST to the address is refused before any token is checked (only the GET stream route is protected). */
  legacyPostBeforeAuth?: boolean;
}

export class FakeMcpHttpServer {
  readonly seen: SeenRequest[] = [];
  tools: MCPTool[] = [{ name: "echo", description: "Echo text back", inputSchema: { type: "object", properties: { text: { type: "string" } } } }];
  /** Answers a request before the default handling; return true when it did. */
  intercept: ((req: SeenRequest, res: ServerResponse) => boolean) | null = null;
  readonly liveSessions = new Set<string>();
  initializeCount = 0;
  url = "";
  private readonly listeners: ServerResponse[] = [];
  private server: Server | null = null;

  constructor(readonly opts: FakeMcpServerOptions = {}) {}

  static async start(opts: FakeMcpServerOptions = {}): Promise<FakeMcpHttpServer> {
    const fake = new FakeMcpHttpServer(opts);
    fake.server = createServer((req, res) => {
      let text = "";
      req.setEncoding("utf8");
      req.on("data", (c: string) => { text += c; });
      req.on("end", () => fake.handle({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body: text ? JSON.parse(text) as MCPJsonRpcMessage : undefined }, res));
    });
    await new Promise<void>(resolve => fake.server!.listen(0, "127.0.0.1", resolve));
    fake.url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}/mcp`;
    return fake;
  }

  /** The POSTed JSON-RPC methods, in order. */
  posted(): string[] {
    return this.seen.filter(r => r.method === "POST").map(r => r.body?.method ?? "(response)");
  }

  /** Sends `message` on every open GET stream. */
  push(message: MCPJsonRpcMessage): void {
    for (const res of this.listeners) res.write(`data: ${JSON.stringify(message)}\n\n`);
  }

  get listenerCount(): number { return this.listeners.length; }

  /** Ends every session, so the next request on one gets 404. */
  expireSessions(): void { this.liveSessions.clear(); }

  /** Ends every open GET stream (in legacy mode, every session with it). */
  dropStreams(): void { for (const res of this.listeners.splice(0)) res.end(); }

  /** Legacy mode: where a stream's endpoint event points, given its session id. */
  legacyEndpoint: (sessionId: string) => string = id => `/messages?sessionId=${id}`;
  private readonly legacyStreams = new Map<string, ServerResponse>();
  private legacyStreamCount = 0;

  async close(): Promise<void> {
    for (const res of this.listeners.splice(0)) res.end();
    this.server?.closeAllConnections();
    await new Promise<void>(resolve => this.server?.close(() => resolve()) ?? resolve());
  }

  /**
   * A protected resource (the OAuth tests): when set, every MCP request must
   * carry `Authorization: Bearer <one of these>`, and any other is answered
   * 401 with a Bearer challenge naming `challengeMetadata`.
   */
  acceptTokens: Set<string> | null = null;
  /** Served at /.well-known/oauth-protected-resource/mcp when set (RFC 9728). */
  protectedResource: Record<string, unknown> | null = null;
  /** The challenge's resource_metadata: default the address above; null sends a Bearer challenge naming none. */
  challengeMetadata: string | null | undefined = undefined;

  private handle(req: SeenRequest, res: ServerResponse): void {
    this.seen.push(req);
    if (this.intercept?.(req, res)) return;
    if (this.answerAsProtectedResource(req, res)) return;
    this.respond(req, res);
  }

  /** The protected-resource metadata, and the 401 a request without an accepted token gets; true when it answered. */
  private answerAsProtectedResource(req: SeenRequest, res: ServerResponse): boolean {
    const origin = new URL(this.url).origin;
    const path = new URL(req.path, origin).pathname;
    if (path.startsWith("/.well-known/")) {
      if (this.protectedResource && path === "/.well-known/oauth-protected-resource/mcp") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(this.protectedResource));
      } else {
        res.writeHead(404).end();
      }
      return true;
    }
    if (!this.acceptTokens) return false;
    if (this.opts.legacySse && this.opts.legacyPostBeforeAuth && req.method === "POST" && path === new URL(this.url).pathname) return false;
    const header = req.headers.authorization ?? "";
    if (header.startsWith("Bearer ") && this.acceptTokens.has(header.slice(7))) return false;
    const metadata = this.challengeMetadata === undefined ? `${origin}/.well-known/oauth-protected-resource/mcp` : this.challengeMetadata;
    res.writeHead(401, { "www-authenticate": metadata ? `Bearer error="invalid_token", resource_metadata="${metadata}"` : "Bearer" }).end();
    return true;
  }

  /** The default answer to `req`: an interceptor that held a request can hand it back here. */
  respond(req: SeenRequest, res: ServerResponse): void {
    if (this.opts.legacySse) { this.respondLegacy(req, res); return; }
    const session = req.headers["mcp-session-id"] as string | undefined;
    if (req.method === "DELETE") { if (session) this.liveSessions.delete(session); res.writeHead(200).end(); return; }
    if (req.method === "GET") {
      if (!this.opts.listen) { res.writeHead(405).end(); return; }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": open\n\n");
      this.listeners.push(res);
      res.on("close", () => { const i = this.listeners.indexOf(res); if (i >= 0) this.listeners.splice(i, 1); });
      return;
    }
    const body = req.body!;
    if (body.method !== "initialize" && (!session || !this.liveSessions.has(session))) { res.writeHead(404).end(); return; }
    const headers: Record<string, string> = {};
    if (body.method === "initialize") {
      const id = `session-${++this.initializeCount}`;
      this.liveSessions.add(id);
      headers["mcp-session-id"] = id;
    }
    if (body.id === undefined || body.method === undefined) { res.writeHead(202).end(); return; }
    this.answer(res, { jsonrpc: "2.0", id: body.id, ...this.result(body) }, headers);
  }

  /** The older HTTP+SSE transport: a GET stream naming the endpoint, POSTs there answered 202 with the reply on the stream. */
  private respondLegacy(req: SeenRequest, res: ServerResponse): void {
    const url = new URL(req.path, "http://fake");
    if (req.method === "GET" && url.pathname === "/mcp") {
      const id = `legacy-${++this.legacyStreamCount}`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: endpoint\ndata: ${this.legacyEndpoint(id)}\n\n`);
      this.legacyStreams.set(id, res);
      this.listeners.push(res);
      res.on("close", () => {
        this.legacyStreams.delete(id);
        const i = this.listeners.indexOf(res);
        if (i >= 0) this.listeners.splice(i, 1);
      });
      return;
    }
    if (req.method !== "POST" || url.pathname !== "/messages") { res.writeHead(this.opts.legacyPostStatus ?? 405).end(); return; }
    const stream = this.legacyStreams.get(url.searchParams.get("sessionId") ?? "");
    if (!stream) { res.writeHead(404).end(); return; }
    res.writeHead(202).end("Accepted");
    const body = req.body!;
    if (body.method === "initialize") this.initializeCount++;
    if (body.id === undefined || body.method === undefined) return;
    stream.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, ...this.result(body) })}\n\n`);
  }

  private result(body: MCPJsonRpcMessage): Pick<MCPJsonRpcMessage, "result" | "error"> {
    const params = (body.params ?? {}) as { protocolVersion?: string; name?: string; arguments?: unknown };
    if (body.method === "initialize") {
      return { result: { protocolVersion: this.opts.protocolVersion ?? params.protocolVersion, capabilities: { tools: { listChanged: true } }, serverInfo: { name: "fake", version: "1" } } };
    }
    if (body.method === "tools/list") return { result: { tools: this.tools } };
    if (body.method === "tools/call") return { result: { content: [{ type: "text", text: `${params.name}: ${JSON.stringify(params.arguments)}` }] } };
    return { error: { code: -32601, message: `Method not found: ${body.method}` } };
  }

  private answer(res: ServerResponse, message: MCPJsonRpcMessage, headers: Record<string, string>): void {
    if (this.opts.reply !== "sse") {
      res.writeHead(200, { "content-type": "application/json", ...headers }).end(JSON.stringify(message));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", ...headers });
    // A server notification first, then the answer split mid-line, with CRLF line ends.
    res.write(`event: message\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "working" } })}\r\n\r\n`);
    const text = `id: 1\r\ndata: ${JSON.stringify(message)}\r\n\r\n`;
    const cut = Math.floor(text.length / 2);
    res.write(text.slice(0, cut));
    setTimeout(() => res.end(text.slice(cut)), 5);
  }
}
