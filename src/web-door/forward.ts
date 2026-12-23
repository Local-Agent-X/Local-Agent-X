/**
 * Carries a signed-in request from the door to the loopback listener it is
 * for, and the answer back. The listener is handed what a browser on this
 * machine would have sent (its own Host and Origin), so every check it makes
 * stays the one it makes for everyone; the answer's loopback origins become
 * the public ones.
 */
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { createLogger } from "../logger.js";
import { loopbackOriginOf, toPublicOrigins, type DoorAddress } from "./addresses.js";
import { withoutDoorCookies } from "./sessions.js";

const logger = createLogger("web-door.forward");

/** Marks a request that came through the door, for the few routes whose answer
 *  would otherwise send the browser to an address only this machine has. */
export const DOOR_HEADER = "x-lax-door";

const HOP_BY_HOP = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "trailers", "transfer-encoding", "upgrade"];
const TRANSLATED_HEADERS = ["location", "access-control-allow-origin", "content-security-policy"];

/** Null when the request comes from a page that is not ours and could change something. */
function inwardHeaders(req: IncomingMessage, door: DoorAddress, port: number): IncomingHttpHeaders | null {
  const headers: IncomingHttpHeaders = {};
  for (const [name, value] of Object.entries(req.headers)) {
    // What a proxy or the phone's tunnel says of a request is not a visitor's to say.
    if (HOP_BY_HOP.includes(name) || name === "forwarded" || name === "referer" || /^x-(lax|forwarded)-/.test(name)) continue;
    headers[name] = value;
  }
  headers.host = `127.0.0.1:${port}`;
  headers[DOOR_HEADER] = "1";
  // The page may be rewritten on the way out; the HTTPS server compresses.
  headers["accept-encoding"] = "identity";
  const cookie = withoutDoorCookies(req.headers.cookie);
  if (cookie) headers.cookie = cookie; else delete headers.cookie;
  if (req.headers.origin !== undefined) {
    const origin = loopbackOriginOf(door, req.headers.origin);
    if (origin === null && (req.method !== "GET" || req.headers.upgrade)) return null;
    headers.origin = origin ?? "null";
  }
  return headers;
}

function outwardHeaders(upstream: IncomingMessage, door: DoorAddress): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(upstream.headers)) {
    if (value === undefined || HOP_BY_HOP.includes(name)) continue;
    headers[name] = TRANSLATED_HEADERS.includes(name) && typeof value === "string" ? toPublicOrigins(door, value) : value;
  }
  return headers;
}

function refuse(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
  res.end(message);
}

export interface ForwardOptions {
  door: DoorAddress;
  port: number;
  /** Changes a page of the interface before it is sent. */
  editPage?: (html: string) => string;
}

export function forwardRequest(req: IncomingMessage, res: ServerResponse, { door, port, editPage }: ForwardOptions): void {
  const headers = inwardHeaders(req, door, port);
  if (!headers) { refuse(res, 403, "This request came from another website."); return; }
  const upstream = httpRequest({ host: "127.0.0.1", port, method: req.method, path: req.url, headers }, (answer) => {
    const out = outwardHeaders(answer, door);
    const isPage = String(answer.headers["content-type"] ?? "").includes("text/html");
    const namesOrigins = req.url?.split("?")[0] === "/api/agent-origin";
    if (!isPage && !namesOrigins) {
      res.writeHead(answer.statusCode ?? 502, out);
      answer.pipe(res);
      answer.on("error", () => res.destroy());
      return;
    }
    const chunks: Buffer[] = [];
    answer.on("data", (chunk: Buffer) => chunks.push(chunk));
    answer.on("error", () => refuse(res, 502, "Agent X stopped answering."));
    answer.on("end", () => {
      const text = toPublicOrigins(door, Buffer.concat(chunks).toString("utf-8"));
      delete out["content-length"];
      delete out["etag"];
      if (isPage) out["cache-control"] = "no-store";
      res.writeHead(answer.statusCode ?? 502, out);
      res.end(isPage && editPage ? editPage(text) : text);
    });
  });
  upstream.on("error", (e) => {
    logger.warn(`[web-door] ${req.method} ${req.url?.split("?")[0]}: ${e.message}`);
    refuse(res, 502, "Agent X is not answering. It may be starting; try again in a moment.");
  });
  res.on("close", () => upstream.destroy());
  req.pipe(upstream);
}

/** A WebSocket: the same request, then both sides joined. */
export function forwardUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, { door, port }: ForwardOptions): void {
  const headers = inwardHeaders(req, door, port);
  if (!headers || headers.origin === undefined) { socket.destroy(); return; }
  const upstream = httpRequest({
    host: "127.0.0.1", port, method: "GET", path: req.url,
    headers: { ...headers, connection: "Upgrade", upgrade: "websocket" },
  });
  const drop = () => { socket.destroy(); upstream.destroy(); };
  socket.on("error", drop);
  upstream.on("error", drop);
  upstream.on("response", drop);
  upstream.on("upgrade", (answer, inner, innerHead) => {
    const lines = [`HTTP/1.1 101 Switching Protocols`, "Connection: Upgrade", "Upgrade: websocket"];
    for (const [name, value] of Object.entries(outwardHeaders(answer, door))) lines.push(`${name}: ${String(value)}`);
    socket.write(lines.join("\r\n") + "\r\n\r\n");
    if (innerHead.length) socket.write(innerHead);
    if (head.length) inner.write(head);
    inner.on("error", drop);
    inner.on("close", () => socket.destroy());
    socket.on("close", () => inner.destroy());
    inner.pipe(socket).pipe(inner);
  });
  upstream.end();
}
