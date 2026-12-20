/**
 * The line every caller of a rate-limited model joins, so that while the
 * provider is refusing, background work comes back one call at a time instead
 * of all at once.
 *
 * Without it each op waited out its own 429 alone. On the owner's subscription
 * a build had eight Opus agents running; when the first 429 came (2026-12-07,
 * 02:06 local), each parked for the same two minutes and re-sent in the same
 * second, new agents kept starting into the refusal, and no call got through
 * for an hour and forty minutes. Here the first refusal opens a cool-down
 * (the provider's own wait, or a minute when it named none), and each caller
 * that then wants the model takes the next place in line: the first at the
 * end of the cool-down, each after it SPACING_MS later. Another 429 in the
 * meantime lengthens the cool-down and the whole line moves back with it.
 *
 * Keyed by model, the unit providers set these limits by. In memory only: a
 * restart ends every op's wait anyway (its retryNotBefore still holds it), and
 * a stale line must never hold up a fresh start. Callers:
 * turn-loop/provider-recovery-ladder.ts (an op parked by a 429, not on the
 * interactive lane: the person waiting in a chat never queues behind a build)
 * and canonical-loop/agent-runner/run.ts (background agent work, before its
 * op exists: a build's agents, reviewers, cron and the rest), and
 * chat-ws/app-message.ts (a message the app posts into a chat whose model is
 * refusing waits until it is not).
 */

/** The gap between two callers' places in line. */
export const RATE_LIMIT_SPACING_MS = 15_000;
/** The cool-down a 429 opens when the provider named no wait. */
export const RATE_LIMIT_DEFAULT_COOLDOWN_MS = 60_000;

interface Line {
  /** When the provider is expected to take calls again. */
  until: number;
  /** The next free place in line, at or after `until`. */
  nextPlace: number;
}

const lines = new Map<string, Line>();
/** The model each chat was last refused on, so a message the app posts into
 *  that chat can wait for it (chat-ws/app-message.ts). */
const refusedChats = new Map<string, string>();

/** A 429 from `model`: open its cool-down, or lengthen the one that is open.
 *  `sessionId`: the chat whose turn was refused. */
export function noteRateLimited(model: string | undefined, retryAfterMs: number | undefined, now = Date.now(), sessionId?: string | null): void {
  if (!model) return;
  if (sessionId) refusedChats.set(sessionId, model);
  const until = now + Math.max(retryAfterMs ?? 0, RATE_LIMIT_DEFAULT_COOLDOWN_MS);
  const line = lines.get(model);
  if (!line || expired(line, now)) {
    lines.set(model, { until, nextPlace: until });
    return;
  }
  // The places already given out move back with the cool-down.
  const moved = Math.max(0, until - line.until);
  line.until = Math.max(line.until, until);
  line.nextPlace = Math.max(line.nextPlace + moved, line.until);
}

/**
 * How long this caller waits before calling `model`, taking the next place in
 * line; 0 when the model is not refusing.
 */
export function takePlaceInLine(model: string | undefined, now = Date.now()): number {
  if (!model) return 0;
  const line = lines.get(model);
  if (!line) return 0;
  if (expired(line, now)) {
    lines.delete(model);
    return 0;
  }
  const place = Math.max(line.nextPlace, now);
  line.nextPlace = place + RATE_LIMIT_SPACING_MS;
  return place - now;
}

/** How often a caller waiting in line says it is still there. */
export const RATE_LIMIT_BEAT_MS = 60_000;

/**
 * Wait for this caller's place in `model`'s line, or not at all when it is not
 * refusing; a stop ends the wait at once. The ms waited.
 *
 * `onBeat` is called every BEAT_MS of the wait: the caller is alive, only
 * held. A build's worker waits here for as long as the provider's limit lasts
 * (hours on a 5-hour window), and its silence limit, which knew nothing of the
 * wait, ended every worker in line after 30 minutes (2026-12-07).
 */
export async function waitForPlaceInLine(model: string | undefined, signal?: AbortSignal, onBeat?: () => void): Promise<number> {
  const waitMs = takePlaceInLine(model);
  if (waitMs <= 0 || signal?.aborted) return 0;
  await new Promise<void>((done) => {
    const timer = setTimeout(finish, waitMs);
    const beat = onBeat ? setInterval(onBeat, RATE_LIMIT_BEAT_MS) : undefined;
    function finish(): void {
      clearTimeout(timer);
      if (beat) clearInterval(beat);
      signal?.removeEventListener("abort", finish);
      done();
    }
    signal?.addEventListener("abort", finish, { once: true });
  });
  return waitMs;
}

/**
 * How long until the model `sessionId` was last refused on takes calls again;
 * 0 when it is not refusing. Takes no place in line: the chat's own turn is on
 * the interactive lane, which never queues.
 */
export function chatCoolDownLeftMs(sessionId: string, now = Date.now()): number {
  const model = refusedChats.get(sessionId);
  const line = model ? lines.get(model) : undefined;
  if (!line || line.until <= now) {
    refusedChats.delete(sessionId);
    return 0;
  }
  return line.until - now;
}

/**
 * How long until `model` takes calls again, without taking a place in line;
 * 0 when it is not refusing. For work that would rather not start at all
 * than queue (canonical-loop/verification-pause.ts).
 */
export function rateLimitCoolDownLeftMs(model: string | undefined, now = Date.now()): number {
  const line = model ? lines.get(model) : undefined;
  return line && line.until > now ? line.until - now : 0;
}

/** The cool-down is over and every place given out has come. */
function expired(line: Line, now: number): boolean {
  return line.until <= now && line.nextPlace <= now;
}

/** Test seam: forget every line. */
export function clearRateLimitLines(): void {
  lines.clear();
  refusedChats.clear();
}
