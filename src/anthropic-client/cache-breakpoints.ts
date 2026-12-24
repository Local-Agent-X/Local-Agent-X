// Anthropic prompt-caching breakpoint placement — the system tier and the
// message tier. Extracted from stream-api.ts so the request builder stays
// readable; these two functions are the whole policy for WHERE a
// `cache_control` marker lands.
//
// Prefix order on the wire is tools → system → messages, so a marker caches
// everything above it. The rule both helpers encode: a breakpoint must sit on
// content that will be BYTE-IDENTICAL on the next request, otherwise the
// cached block is re-written every turn at 1.25x and never read back at 0.1x.

import type { AnthropicContent, AnthropicMessage } from "./types.js";

export type CacheTtl = "1h";
export type CacheControl = { type: "ephemeral"; ttl?: CacheTtl };
export type SystemBlock = { type: "text"; text: string; cache_control?: CacheControl };

/**
 * The lifetime of the conversation's breakpoints: one hour on the
 * subscription, the 5-minute default on an API key.
 *
 * A reply that comes more than five minutes after the last one is the common
 * case in a chat, and at five minutes it found the conversation expired and
 * wrote all of it again: 84k tokens for one message 5 min 6 s after the last
 * (glasses chat, 2026-11-27); about 70% of two weeks' cache writes came in
 * rewrites over 50k. An hour costs 2x instead of 1.25x on what each round
 * adds, a few thousand tokens. An API key keeps the default: billed per token,
 * an agent loop whose rounds start under five minutes apart pays that extra
 * for nothing. When the conversation is on an hour, so is every marker before
 * it: an hour-long entry may not follow a 5-minute one.
 */
export function conversationCacheTtl(subscription: boolean): CacheTtl | undefined {
  return subscription ? "1h" : undefined;
}

function cacheControl(ttl?: CacheTtl): CacheControl {
  return ttl ? { type: "ephemeral", ttl } : { type: "ephemeral" };
}

// True when splitSystemBlocks will emit a [stable | volatile] pair. Only then
// is the tools + stable-system prefix worth a 1-hour breakpoint on an API key:
// it changes rarely (a grown tool set, an edited prompt file), so the 2x write
// is paid seldom while every 5-60 minute pause between user messages reads it
// back instead of re-writing it.
export function hasStableSystemSplit(systemPrompt: string, stableLen?: number): boolean {
  return stableLen !== undefined && stableLen > 0 && stableLen < systemPrompt.length;
}

// System prompt → text blocks. Without a valid split point: one block carrying
// the breakpoint (the long-standing behavior). With one: [stable w/ breakpoint,
// volatile tail uncached], so a per-turn tail rewrite costs only the tail
// instead of missing the whole tools+system tier.
// `ttl` is the conversation's (conversationCacheTtl): a single block must not
// expire before the conversation entries that follow it.
export function splitSystemBlocks(systemPrompt: string, stableLen?: number, tailInMessages = false, ttl?: CacheTtl): SystemBlock[] {
  if (hasStableSystemSplit(systemPrompt, stableLen)) {
    const stable: SystemBlock = { type: "text", text: systemPrompt.slice(0, stableLen), cache_control: cacheControl("1h") };
    // The tail travels at the end of the conversation instead (withSystemTail).
    return tailInMessages ? [stable] : [stable, { type: "text", text: systemPrompt.slice(stableLen) }];
  }
  return [{ type: "text", text: systemPrompt, cache_control: cacheControl(ttl) }];
}

/** What opens the system prompt's per-turn tail when it is sent in the conversation. */
export const SYSTEM_TAIL_HEADER =
  "[From the app, not from the user: this turn's context. It continues your system prompt and has the same standing.]\n";

// The system prompt's per-turn tail (memory recalled for this message, the
// clock, notices), sent as the last text of the last user row instead of as a
// system block. A system block that changes every turn sits IN FRONT of the
// conversation, so nothing after it can be read from cache: a spoken turn
// re-sent its whole thread uncached every time, 10K tokens on a fresh thread
// and 120K on a long one, and the wait for the first word grew with it
// (2026-11-10). At the end, everything before it is byte-identical turn over
// turn. The row it lands on is volatile: the caller counts it in the
// ephemeral tail so the breakpoint sits beneath it.
export function withSystemTail(messages: AnthropicMessage[], tail: string): AnthropicMessage[] {
  const block: AnthropicContent = { type: "text", text: SYSTEM_TAIL_HEADER + tail };
  const last = messages[messages.length - 1];
  if (!last || last.role !== "user") return [...messages, { role: "user", content: [block] }];
  const own: AnthropicContent[] = typeof last.content === "string"
    ? (last.content ? [{ type: "text", text: last.content }] : [])
    : last.content;
  return [...messages.slice(0, -1), { ...last, content: [...own, block] }];
}

// Message-tier breakpoint: mark the last block of the last STABLE message so
// the conversation prefix up to that point is cacheable. String content
// becomes a single text block (cache_control only exists on block form).
// No-op when the flag is off or the conversation is empty.
//
// `ephemeralTail` (default 0) is how many trailing messages the caller sends
// on this turn only — a redirect, or the system prompt's per-turn tail. Marking the true last message there caches VOLATILE bytes:
// the prefix diverges at that block every turn, nothing can be read back, and
// the entire conversation is re-written to cache each turn at 1.25x for
// nothing (measured: 4.85M written / 4.39M read on a 76-turn chat, with
// cacheRead pinned at exactly the system-tier figure every single turn).
// Marking beneath the tail keeps the cached region byte-identical turn over
// turn. The count is in POST-conversion messages — the tail rows must survive
// convertMessages 1:1 (plain user text does).
export function markConversationCache(
  messages: AnthropicMessage[],
  enabled?: boolean,
  ephemeralTail = 0,
  /** POST-conversion indexes of the rows where the history is settled
   *  (settledBreakpoints): each gets a breakpoint of its own. */
  settled: readonly number[] = [],
  ttl?: CacheTtl,
): AnthropicMessage[] {
  const idx = mainBreakpointIndex(messages.length, enabled, ephemeralTail);
  if (idx < 0) return messages;
  const out = [...messages];
  markMessage(out, idx, ttl);
  for (const at of settledBreakpoints(messages.length, enabled, ephemeralTail, settled)) markMessage(out, at, ttl);
  return out;
}

/** The message the conversation's main breakpoint goes on, or -1 for none. */
function mainBreakpointIndex(count: number, enabled: boolean | undefined, ephemeralTail: number): number {
  if (!enabled || count === 0) return -1;
  // A tail that would swallow the whole conversation leaves NOTHING stable to
  // mark. The old clamp pinned the marker at index 0 — i.e. onto the very row
  // the caller just declared volatile, which is the one thing this file
  // forbids: the block is re-written at 1.25x every turn and never read back.
  // Emitting no marker at all is strictly better (the system tier still
  // carries its own breakpoint), and the message tier starts paying again on
  // the first turn there is a stable row beneath the tail.
  if (ephemeralTail >= count) return -1;
  return count - 1 - Math.max(0, ephemeralTail);
}

/** How many settled rows a request marks besides the conversation's end. */
export const MAX_SETTLED_BREAKPOINTS = 2;

/**
 * The settled rows that get a breakpoint: the last two that sit strictly below
 * the main one.
 *
 * Entries are written only where a request carries a marker, and a marker
 * looks back twenty blocks for one. So a request whose history changed after
 * some row (a new message stubs the turn before last, a prune batch stubs old
 * rounds) reads nothing back unless it marks a row an earlier request marked,
 * before the change. Two markers do it: the earlier sits where an earlier
 * request wrote, and is read; the later is written, for the next request
 * whose history changes after it. Measured before there were two
 * (2026-12-24, a chat of 150 rows on the subscription): every new message
 * wrote the whole conversation again, 100K+ tokens at twice the input price,
 * with only the tools and the fixed system text read.
 */
export function settledBreakpoints(
  count: number,
  enabled: boolean | undefined,
  ephemeralTail: number | undefined,
  settled: readonly number[] | undefined,
): number[] {
  const idx = mainBreakpointIndex(count, enabled, ephemeralTail ?? 0);
  if (idx < 0 || !settled) return [];
  const below = [...new Set(settled)].filter((at) => at >= 0 && at < idx);
  return below.sort((a, b) => a - b).slice(-MAX_SETTLED_BREAKPOINTS);
}

/**
 * Whether the tools keep a marker of their own. A request may carry four. The
 * system prompt's comes after the tools in the prefix and caches them with it,
 * and the lookback from it reaches a tools entry another request wrote, so
 * with two settled rows marked the tools' own is the one to give up.
 */
export function toolsKeepBreakpoint(settledMarked: number): boolean {
  return settledMarked < MAX_SETTLED_BREAKPOINTS;
}

/** Put the breakpoint on the last block of out[idx], in place. */
function markMessage(out: AnthropicMessage[], idx: number, ttl?: CacheTtl): void {
  const target = out[idx];
  let content: AnthropicContent[];
  if (typeof target.content === "string") {
    if (!target.content) return;
    content = [{ type: "text", text: target.content, cache_control: cacheControl(ttl) }];
  } else {
    if (target.content.length === 0) return;
    content = [...target.content];
    content[content.length - 1] = { ...content[content.length - 1], cache_control: cacheControl(ttl) };
  }
  out[idx] = { ...target, content };
}
