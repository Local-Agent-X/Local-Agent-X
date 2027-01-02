// Keeps a chat's Claude prompt cache from expiring while the person is away.
//
// A cached prefix lives for its TTL (an hour on the subscription, five minutes
// on an API key: cache-breakpoints.ts conversationCacheTtl), counted from the
// start of the last request that read or wrote it; a read renews it at no extra
// cost. A reply that comes after it expired writes the whole conversation
// again, at 2x (1 h) or 1.25x (5 min) the input price, where a read costs
// 0.05-0.1x. So shortly before the entry would expire, the last request is
// sent again with `max_tokens: 0` and streaming off: the API reads the prefix,
// renews it, and returns no reply and bills no output tokens.
//
// Bounds, so an absence never costs more than it saves:
//   - only a chat a person types into (the chat runner sets keepCacheWarm);
//     builds, sub-agents and background jobs are machine-paced and never wait;
//   - at most KEEP_ALIVES_PER_PAUSE between two real requests, so a chat left
//     for the day costs three reads, never more;
//   - none for a prefix under MIN_WARM_PREFIX_TOKENS, where a rewrite is cheap;
//   - none for a request max_tokens 0 is refused with (budget thinking, a
//     structured output, a forced tool, server-side compaction);
//   - the first keep-alive that comes back mostly WRITTEN instead of read means
//     the entry was already gone or the prefix differs: warming stops for that
//     chat for the rest of the process instead of paying a rewrite each pause;
//   - a real request for the chat holds the timer (holdKeepAlive);
//   - none when the prompt in front of the conversation is not the one the
//     next message will send (prefix-inputs.ts): what that request carries
//     besides the messages (system prompt, tools, model, settings) changed
//     between the chat's last two requests, or the files it is built from
//     (config/system-prompt.md, config/agent-rules.md, settings) changed
//     since the last one. Warming a prefix the next request does not use buys
//     nothing; the check errs toward skipping, which costs at most the
//     rewrite there would have been without a keep-alive.
// Every keep-alive is written to the cost ledger like any other request.

import { API_BASE } from "./request.js";
import { buildOAuthHeaders } from "./oauth-direct.js";
import { trackUsage } from "../cost-tracker.js";
import { recordProviderUsage } from "../providers/usage-windows.js";
import { createLogger } from "../logger.js";
import type { StreamOptions } from "./types.js";
import { isPrivateSession } from "../session/private-session.js";
import { noteRequestHead, prefixInputsStamp, _resetPrefixInputsForTests } from "./prefix-inputs.js";

const logger = createLogger("anthropic-client.cache-keep-alive");

/** Keep-alives between two real requests of one chat. */
export const KEEP_ALIVES_PER_PAUSE = 3;
/** Below this many cached tokens a rewrite costs less than it is worth warming. */
export const MIN_WARM_PREFIX_TOKENS = 1024;
/** When in the entry's life the keep-alive is sent: early enough that a slow
 *  network or a busy event loop still lands it before expiry. */
export const FIRE_AT_FRACTION = 5 / 6;
/** A keep-alive that reads less than this share of the prefix missed. */
const MISS_BELOW = 0.5;
const REQUEST_TIMEOUT_MS = 60_000;

export const CACHE_TTL_MS = { "5m": 5 * 60_000, "1h": 60 * 60_000 } as const;

export interface KeepAliveTarget {
  sessionId: string;
  model: string;
  /** The request that was just answered, as it was sent. */
  body: Record<string, unknown>;
  /** Its headers. On the subscription the bearer is renewed when the keep-alive fires. */
  headers: Record<string, string>;
  subscription: boolean;
  ttlMs: number;
  /** When that request started; the entry's life is counted from there. */
  startedAt: number;
  /** Tokens it read from or wrote to the cache: the prefix a keep-alive keeps. */
  cachedTokens: number;
}

interface Pending { target: KeepAliveTarget; body: Record<string, unknown>; left: number; timer: NodeJS.Timeout; inputs: string }

const pending = new Map<string, Pending>();
const missed = new Set<string>();

/**
 * The request a keep-alive sends: the same one, without a reply. Null when
 * the API refuses `max_tokens: 0` with something the request carries, which
 * cannot be dropped without changing the cached prefix.
 */
export function keepAliveBody(body: Record<string, unknown>): Record<string, unknown> | null {
  const thinking = body.thinking as { type?: string } | undefined;
  const output = body.output_config as { format?: unknown } | undefined;
  const choice = body.tool_choice as { type?: string } | undefined;
  if (thinking?.type === "enabled") return null;
  if (output?.format !== undefined) return null;
  if (choice?.type === "tool" || choice?.type === "any") return null;
  if (body.compaction !== undefined || body.context_management !== undefined) return null;
  // Streaming is a transport option, not part of the prefix: off for this one.
  return { ...body, stream: false, max_tokens: 0 };
}

/**
 * The keep-alive for one request of streamViaAPI: holds the chat's timer now,
 * as the request starts, and arms it from the answered request. Null for a
 * request that is not a person's chat (StreamOptions.keepCacheWarm).
 */
export function keepAliveFor(options: StreamOptions, model: string, subscription: boolean, ttl: "1h" | undefined) {
  const sessionId = options.keepCacheWarm ? options.sessionId : undefined;
  if (!sessionId) return null;
  holdKeepAlive(sessionId);
  const startedAt = Date.now();
  return {
    arm(body: Record<string, unknown>, headers: Record<string, string>, usage: { cacheReadTokens?: number; cacheCreateTokens?: number }) {
      armKeepAlive({
        sessionId, model, body, headers, subscription, startedAt,
        ttlMs: CACHE_TTL_MS[ttl ?? "5m"],
        cachedTokens: (usage.cacheReadTokens ?? 0) + (usage.cacheCreateTokens ?? 0),
      });
    },
  };
}

/** A real request for this chat is starting: no keep-alive while it runs. */
export function holdKeepAlive(sessionId: string): void {
  const p = pending.get(sessionId);
  if (!p) return;
  clearTimeout(p.timer);
  pending.delete(sessionId);
}

/** Warm this chat's cache until the next real request, within the bounds above. */
export function armKeepAlive(target: KeepAliveTarget): void {
  holdKeepAlive(target.sessionId);
  const headChanged = noteRequestHead(target.sessionId, target.body);
  if (missed.has(target.sessionId) || target.cachedTokens < MIN_WARM_PREFIX_TOKENS) return;
  if (headChanged) {
    logger.info(`[cache-keep-alive] ${target.sessionId}: not warming, the prompt before the conversation changed between its last two requests`);
    return;
  }
  const body = keepAliveBody(target.body);
  if (!body) return;
  schedule({ target, body, left: KEEP_ALIVES_PER_PAUSE, timer: undefined as unknown as NodeJS.Timeout, inputs: prefixInputsStamp() }, target.startedAt);
}

function schedule(p: Pending, lastStart: number): void {
  const due = lastStart + p.target.ttlMs * FIRE_AT_FRACTION;
  p.timer = setTimeout(() => { void fire(p); }, Math.max(0, due - Date.now()));
  p.timer.unref?.();
  pending.set(p.target.sessionId, p);
}

async function headersFor(t: KeepAliveTarget): Promise<Record<string, string> | null> {
  if (!t.subscription) return t.headers;
  // An hour on, the bearer the request carried may have expired.
  const { getAnthropicDirectToken } = await import("../auth/anthropic.js");
  const token = await getAnthropicDirectToken().catch(() => null);
  // The betas are the request's own: its body is sent again as it was, and a
  // field one of them unlocks (thinking.display "updates") is a 400 without it.
  const betas = t.headers["anthropic-beta"];
  return token ? { ...buildOAuthHeaders(token), "user-agent": t.headers["user-agent"], ...(betas ? { "anthropic-beta": betas } : {}) } : null;
}

async function fire(p: Pending): Promise<void> {
  const { sessionId } = p.target;
  if (pending.get(sessionId) !== p) return;
  if (isPrivateSession(sessionId)) return stop(p, "the chat is private");
  if (prefixInputsStamp() !== p.inputs) return stop(p, "the files the prompt is built from changed since the last request");
  p.left -= 1;
  const startedAt = Date.now();
  try {
    const headers = await headersFor(p.target);
    if (!headers) return stop(p, "no sign-in to send it with");
    const response = await fetch(`${API_BASE}/v1/messages`, {
      method: "POST", headers, body: JSON.stringify(p.body), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    recordProviderUsage("anthropic", response.headers, Date.now(), startedAt);
    if (!response.ok) return stop(p, `HTTP ${response.status}`);
    const usage = ((await response.json()) as { usage?: Record<string, number> }).usage ?? {};
    const read = usage.cache_read_input_tokens ?? 0;
    const written = usage.cache_creation_input_tokens ?? 0;
    record(p.target, usage.input_tokens ?? 0, read, written);
    if (pending.get(sessionId) !== p) return; // a real request started meanwhile and holds the chat
    if (read < p.target.cachedTokens * MISS_BELOW) {
      missed.add(sessionId);
      return stop(p, `it missed (read ${read} of ${p.target.cachedTokens}, wrote ${written}); not warming this chat again`);
    }
    logger.info(`[cache-keep-alive] ${sessionId}: kept ${read} tokens warm (${p.left} left this pause)`);
    if (p.left > 0) schedule(p, startedAt);
    else pending.delete(sessionId);
  } catch (e) {
    stop(p, (e as Error).message);
  }
}

function record(t: KeepAliveTarget, input: number, read: number, written: number): void {
  trackUsage(t.sessionId, t.model, t.subscription ? "anthropic" : "anthropic-api", input, 0, undefined,
    t.subscription ? "oauth" : undefined, { readTokens: read, writeTokens: written }, "cache-keep-alive");
}

function stop(p: Pending, why: string): void {
  if (pending.get(p.target.sessionId) === p) pending.delete(p.target.sessionId);
  logger.info(`[cache-keep-alive] ${p.target.sessionId}: stopped, ${why}`);
}

/** Test-only: what is waiting, and a clean slate. */
export function _pendingKeepAlive(sessionId: string): { left: number } | undefined {
  const p = pending.get(sessionId);
  return p ? { left: p.left } : undefined;
}
export function _resetKeepAliveForTests(): void {
  for (const p of pending.values()) clearTimeout(p.timer);
  pending.clear();
  missed.clear();
  _resetPrefixInputsForTests();
}
