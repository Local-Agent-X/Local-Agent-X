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
 * op exists: a build's agents, reviewers, cron and the rest).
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

/** A 429 from `model`: open its cool-down, or lengthen the one that is open. */
export function noteRateLimited(model: string | undefined, retryAfterMs: number | undefined, now = Date.now()): void {
  if (!model) return;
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

/**
 * Wait for this caller's place in `model`'s line, or not at all when it is not
 * refusing; a stop ends the wait at once. The ms waited.
 */
export async function waitForPlaceInLine(model: string | undefined, signal?: AbortSignal): Promise<number> {
  const waitMs = takePlaceInLine(model);
  if (waitMs <= 0 || signal?.aborted) return 0;
  await new Promise<void>((done) => {
    const timer = setTimeout(finish, waitMs);
    function finish(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      done();
    }
    signal?.addEventListener("abort", finish, { once: true });
  });
  return waitMs;
}

/** The cool-down is over and every place given out has come. */
function expired(line: Line, now: number): boolean {
  return line.until <= now && line.nextPlace <= now;
}

/** Test seam: forget every line. */
export function clearRateLimitLines(): void {
  lines.clear();
}
