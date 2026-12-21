/**
 * The app's running token count: every model round of every op (any chat,
 * open or not, a worker, a background agent), summed since the server
 * started. It is what a theme's `s.tokensTotal` reads (public/js/skin-effects.js),
 * so an effect can react to all of the app's work, not only the chat on
 * screen, whose exact count is `s.tokens`.
 *
 * Fed from the canonical event seam (event-emitter.ts projectCanonicalEvent),
 * which a worker process's events reach through the relay too: each
 * `turn_committed` carries its round's tokens (`usage.roundTokens`, stamped
 * by checkpoint.ts from op-usage.ts `roundTokensOf`). A count, nothing of the session's
 * content. In memory only: a restart starts it at 0 again, and the page
 * (chat-ws-handler.js) keeps its own count going up across that.
 */
import type { CanonicalEvent } from "./types.js";

/** A frame goes out at most this often; a burst of rounds sends one. */
const COALESCE_MS = 250;
/** Rounds already counted, so an event projected twice (a relay redelivery)
 *  is counted once. Bounded: only recent rounds can come again. */
const SEEN_CAP = 4096;

let total = 0;
let since = Date.now();
const seen = new Set<string>();
let broadcaster: ((count: AppTokenCount) => void) | null = null;
let timer: NodeJS.Timeout | null = null;

/** The count, and when it started (ms): a restart is a new `since`. */
export interface AppTokenCount { total: number; since: number }

/** Wired by the chat socket (chat-ws/bridge-wiring.ts): the live update. */
export function setAppTokensBroadcaster(fn: ((count: AppTokenCount) => void) | null): void {
  broadcaster = fn;
}

/** The count now, for a tab that has just connected. */
export function appTokenCount(): AppTokenCount {
  return { total, since };
}

export function recordAppTokenEvent(event: CanonicalEvent): void {
  if (event.type !== "turn_committed") return;
  const body = (event.body ?? {}) as { turnIdx?: unknown; usage?: { roundTokens?: unknown } };
  const round = body.usage?.roundTokens;
  if (typeof round !== "number" || round <= 0) return;
  const key = `${event.opId}#${String(body.turnIdx)}`;
  if (seen.has(key)) return;
  seen.add(key);
  if (seen.size > SEEN_CAP) seen.delete(seen.values().next().value as string);
  total += round;
  if (!timer && broadcaster) {
    timer = setTimeout(() => { timer = null; try { broadcaster?.({ total, since }); } catch { /* a send must never break the loop */ } }, COALESCE_MS);
    timer.unref?.();
  }
}

/** Test-only. */
export function _resetAppTokenMeterForTests(): void {
  total = 0;
  since = Date.now();
  seen.clear();
  if (timer) clearTimeout(timer);
  timer = null;
  broadcaster = null;
}
