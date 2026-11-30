// An in-process MCP server speaking Streamable HTTP, for the transport's and
// the tool pin's tests: initialize (issuing a session id), tools/list,
// tools/call, 202 for notifications, a JSON or event-stream reply, an
// optional GET stream it can push on, and DELETE. Every request is recorded
// with its headers.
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
      req.on("end", () => fake.handle({ method: req.method ?? "", headers: req.headers, body: text ? JSON.parse(text) as MCPJsonRpcMessage : undefined }, res));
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

  async close(): Promise<void> {
    for (const res of this.listeners.splice(0)) res.end();
    this.server?.closeAllConnections();
    await new Promise<void>(resolve => this.server?.close(() => resolve()) ?? resolve());
  }

  private handle(req: SeenRequest, res: ServerResponse): void {
    this.seen.push(req);
    if (this.intercept?.(req, res)) return;
    this.respond(req, res);
  }

  /** The default answer to `req`: an interceptor that held a request can hand it back here. */
  respond(req: SeenRequest, res: ServerResponse): void {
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
