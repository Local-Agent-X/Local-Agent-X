import type { IncomingMessage, ServerResponse } from "node:http";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { ServerEvent } from "./types.js";
import type { AppChatEvent } from "./server/app-chat-turn.js";
import { redactCredentials, redactEventCredentials } from "./security/index.js";
import { getRuntimeConfig } from "./config.js";
import { toolMessageStatus } from "./tool-execution/tool-message-carry.js";
import { wrapUpOf } from "./tools/wrap-up.js";
import { isHarnessRow } from "./harness-rows.js";

import { RESERVED_KEYS } from "./util/reserved-keys.js";
import { createLogger } from "./logger.js";
const logger = createLogger("server-utils");

/** Canonical failure-atomic writer, re-exported for existing server callers. */
export { atomicWriteFileSync } from "./util/json-store.js";

// ── Multipart parser ──
export interface MultipartPart { filename?: string; name?: string; data: Buffer; contentType?: string }
export function parseMultipart(body: Buffer, boundary: string): MultipartPart[] {
  const parts: MultipartPart[] = [];
  const sep = Buffer.from(`--${boundary}`);
  let pos = 0;
  while (pos < body.length) {
    const start = body.indexOf(sep, pos);
    if (start === -1) break;
    const nextStart = body.indexOf(sep, start + sep.length + 2);
    if (nextStart === -1) break;
    const partBuf = body.subarray(start + sep.length + 2, nextStart - 2);
    const headerEnd = partBuf.indexOf("\r\n\r\n");
    if (headerEnd === -1) { pos = nextStart; continue; }
    const headerStr = partBuf.subarray(0, headerEnd).toString();
    const data = partBuf.subarray(headerEnd + 4);
    const filenameMatch = headerStr.match(/filename="([^"]+)"/);
    const nameMatch = headerStr.match(/name="([^"]+)"/);
    const ctMatch = headerStr.match(/Content-Type:\s*(.+)/i);
    parts.push({
      filename: filenameMatch?.[1],
      name: nameMatch?.[1],
      data,
      contentType: ctMatch?.[1]?.trim(),
    });
    pos = nextStart;
  }
  return parts;
}

/** Extract text from a message content field (handles string and content-block arrays) */
function extractText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .filter((b: any) => b && b.type === "text" && typeof b.text === "string")
      .map((b: any) => b.text.trim())
      .filter(Boolean)
      .join("\n\n");
  }
  return "";
}

/** Extract all useful output from an agent's message history */
/** The recap of a wrap_up call in an assistant row's tool calls, if any. */
function wrapUpRecap(toolCalls: unknown): string {
  if (!Array.isArray(toolCalls)) return "";
  for (const call of toolCalls) {
    const fn = (call as { function?: { name?: unknown; arguments?: unknown } })?.function;
    if (fn?.name !== "wrap_up" || typeof fn.arguments !== "string") continue;
    try { return wrapUpOf(JSON.parse(fn.arguments) as Record<string, unknown>)?.recap ?? ""; }
    catch { return ""; } // unparseable args: wrap_up refused them, so there is no recap
  }
  return "";
}

export function extractAgentOutput(messages: Array<{ role: string; content?: unknown; tool_calls?: unknown }>): string {
  // Scope to the current response: everything after the last real user turn.
  // On a single-run result that's the whole array; on a borrowed multi-turn
  // session it isolates this turn so an earlier, longer answer can't win the
  // "longest" pick below. A row the harness wrote (a nudge, the digest, a
  // worker's report) wears the user's role and is kept in this array
  // (harness-rows.ts), but the request runs on across it: it is no boundary.
  // Read as one, a nudge cut the report off from the reply to the nudge, and
  // three read-only workers each returned "the report is in my previous
  // message" in place of the report (2026-12-23).
  let start = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user" && !isHarnessRow(messages[i] as ChatCompletionMessageParam)) { start = i + 1; break; }
  }

  const assistantParts: string[] = [];
  const toolParts: string[] = [];
  for (let i = start; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === "assistant") {
      const text = extractText(msg.content);
      if (text) assistantParts.push(text);
      // A run that closed with wrap_up and no text answered in its recap;
      // without this the fallback below reported wrap_up's own receipt
      // ("[ok] Shown to the user as the turn's recap.") as the result.
      const recap = wrapUpRecap(msg.tool_calls);
      if (recap) assistantParts.push(recap);
    }
    if (msg.role === "tool") {
      const text = extractText(msg.content);
      if (text && toolMessageStatus(msg) !== "blocked" && text.length > 10) {
        toolParts.push(text.length > 500 ? text.slice(0, 500) + "..." : text);
      }
    }
  }
  // The deliverable is the LONGEST substantial assistant message of the turn,
  // not the last. A trailing completion-coda ("done — the report is above") is
  // short and must never displace the real report that precedes it. Falls back
  // to joining everything when nothing clears the bar.
  let output = "";
  if (assistantParts.length > 0) {
    const substantial = assistantParts.filter(p => p.length > 200);
    output = substantial.length > 0
      ? substantial.reduce((longest, p) => (p.length > longest.length ? p : longest))
      : assistantParts.join("\n\n");
  }
  if (!output && toolParts.length > 0) {
    output = toolParts.join("\n\n");
  }
  if (output.length > 50000) output = output.slice(0, 50000) + "\n\n[truncated]";
  return output;
}

// Session ID validation: the pattern the phone mints within (vendored sessions.ts).
export { isValidSessionId } from "./broker-transport/vendor/index.js";

// Strip file paths, stack traces from error messages sent to clients
export function safeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  let safe = raw
    .replace(/[A-Z]:\\[^\s:'"]+/gi, "[path]")
    .replace(/\/(?:home|usr|tmp|var|Users|root|etc|mnt|opt|srv|run|proc|sys|boot|dev)\b[^\s:'"]+/gi, "[path]")
    .replace(/(?:\.\.\/){2,}[^\s:'"]+/g, "[path]")
    .replace(/\\\\[^\s:'"]+/g, "[path]")
    .replace(/\bnode_modules[/\\][^\s:'"]+/g, "[module]");
  safe = safe.replace(/\s+at\s+.+\(.+\)/g, "");
  if (safe.length > 200) safe = safe.slice(0, 197) + "...";
  return safe;
}

// ── CORS: loopback-only for mutations ──

let serverPort = "7007";
export function setServerPort(port: string) { serverPort = port; }

const LOOPBACK_ORIGINS = new Set([
  "http://localhost", "http://127.0.0.1", "http://[::1]",
  "https://localhost", "https://127.0.0.1", "https://[::1]",
]);

export function isLoopbackOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    const base = `${parsed.protocol}//${parsed.hostname}`;
    if (!LOOPBACK_ORIGINS.has(base)) return false;
    const originPort = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    return originPort === serverPort;
  } catch {
    return false;
  }
}

export function corsHeaders(req: IncomingMessage): Record<string, string> {
  const origin = req.headers.origin;
  if (origin && isLoopbackOrigin(origin)) {
    return {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Vary": "Origin",
    };
  }
  return {};
}

export function jsonResponse(res: ServerResponse, status: number, data: unknown, req?: IncomingMessage) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    ...(req ? corsHeaders(req) : {}),
  };
  res.writeHead(status, headers);
  res.end(JSON.stringify(data));
}

/** Open `res` as an event stream, `headers` added, and keep it alive through slow
 *  turns. Call the returned function when the turn ends, client gone or not. */
export function openEventStream(res: ServerResponse, headers: Record<string, string>): () => void {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", ...headers });
  const heartbeat = setInterval(() => { if (!res.destroyed) res.write(": heartbeat\n\n"); }, 15_000);
  return () => { clearInterval(heartbeat); if (!res.writableEnded) res.end(); };
}

/** Send one event, credentials masked; nothing once the response has ended or its
 *  client has gone. redactEventCredentials knows only the main chat's events, so
 *  the text of an app chat's `delta` and `replace` is masked here. */
export function sseWrite(res: ServerResponse, event: ServerEvent | AppChatEvent) {
  if (res.writableEnded || res.destroyed) return;
  const masked = event.type === "delta" || event.type === "replace"
    ? { ...event, text: redactCredentials(event.text) }
    : redactEventCredentials(event as ServerEvent);
  res.write(`data: ${JSON.stringify(masked)}\n\n`);
}

export async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  const MAX_BODY = getRuntimeConfig().maxRequestBodyBytes;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("Request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf-8");
}


/** An upload's whole body, or null when it is over `maxBytes`. One that is over
 *  is still read to its end, and thrown away, before the caller answers: a
 *  connection closed on a client that is still sending loses it the answer
 *  ("connection reset" in place of "too large"). */
export async function readUploadBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total <= maxBytes) chunks.push(chunk as Buffer);
    else chunks.length = 0;
  }
  return total > maxBytes ? null : Buffer.concat(chunks);
}

export async function safeParseBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const raw = await readBody(req);
  try {
    return JSON.parse(raw, (key: string, value: unknown) => {
      if (RESERVED_KEYS.has(key)) return undefined;
      return value;
    }) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** The body with every key it was sent with, for a route that refuses what uses
 *  a reserved one (util/reserved-keys.ts) instead of leaving that part out. */
export async function parseBodyAsSent(req: IncomingMessage): Promise<unknown> {
  const raw = await readBody(req);
  try { return JSON.parse(raw); } catch { return null; }
}

// ── Rate Limiting: token bucket per auth token (falls back to IP) ──

const rateLimits = new Map<string, { tokens: number; lastRefill: number }>();

export function getRateLimitKey(req: IncomingMessage): string {
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (token) return `tok:${token.slice(0, 16)}`;
  return `ip:${req.socket.remoteAddress || "unknown"}`;
}

export function checkRateLimit(key: string): boolean {
  const cfg = getRuntimeConfig();
  const RATE_LIMIT_MAX = cfg.rateLimitMax;
  const RATE_LIMIT_REFILL_PER_SEC = cfg.rateLimitRefillPerSec;
  const now = Date.now();
  let bucket = rateLimits.get(key);
  if (!bucket) {
    bucket = { tokens: RATE_LIMIT_MAX, lastRefill: now };
    rateLimits.set(key, bucket);
  }
  const elapsed = Math.max(0, (now - bucket.lastRefill) / 1000);
  bucket.tokens = Math.min(RATE_LIMIT_MAX, bucket.tokens + elapsed * RATE_LIMIT_REFILL_PER_SEC);
  bucket.lastRefill = now;

  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
}

// Periodic cleanup of stale rate limit entries
setInterval(() => {
  const cutoff = Date.now() - 300_000;
  for (const [key, bucket] of rateLimits) {
    if (bucket.lastRefill < cutoff) rateLimits.delete(key);
  }
}, 300_000);

// ── Auth Flood Guard ──
const authFloodGuard = new Map<string, { failures: number; lockedUntil: number }>();

export function recordAuthFailure(ip: string): void {
  const cfg = getRuntimeConfig();
  const AUTH_MAX_FAILURES = cfg.authMaxFailures;
  const AUTH_LOCKOUT_MS = cfg.authLockoutMs;
  const entry = authFloodGuard.get(ip) || { failures: 0, lockedUntil: 0 };
  entry.failures++;
  if (entry.failures >= AUTH_MAX_FAILURES) {
    entry.lockedUntil = Date.now() + AUTH_LOCKOUT_MS;
    entry.failures = 0;
    logger.warn(`[auth] IP ${ip} locked out for ${AUTH_LOCKOUT_MS / 1000}s after ${AUTH_MAX_FAILURES} failed attempts`);
  }
  authFloodGuard.set(ip, entry);
}

export function getAuthFloodGuard() { return authFloodGuard; }

// Prune stale lockouts
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of authFloodGuard) {
    if (entry.lockedUntil < now && entry.failures === 0) authFloodGuard.delete(ip);
  }
}, 600_000);
