/**
 * A manual compact holds the session's next turn until it finishes.
 *
 * Compacting (routes/chat/compact-route.ts) reads the transcript, waits
 * seconds for a summary, then saves a rewritten one. A turn that started in
 * between would read the long transcript and save its reply over the
 * compacted one, or be overwritten by it. So a turn waits here, at the very
 * start, before it reads anything: the message sent during a compact runs
 * against the compacted chat.
 */

/** Longest a turn waits on a compact that never settles. The summary call
 *  has its own timeout; this is the net under it, so a wedged compact can
 *  delay a message but never swallow it. */
export const COMPACTION_HOLD_MAX_MS = 120_000;

const holds = new Map<string, Promise<void>>();

/** Run `work` with the session's next turn held until it settles. */
export async function holdTurnsDuring<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
  const run = work();
  const settled = run.then(() => undefined, () => undefined);
  holds.set(sessionId, settled);
  try {
    return await run;
  } finally {
    if (holds.get(sessionId) === settled) holds.delete(sessionId);
  }
}

/** True while a compact holds the session. */
export function isCompactionHeld(sessionId: string): boolean {
  return holds.has(sessionId);
}

/** Wait for a compact on the session to finish (at most `maxMs`). Resolves
 *  at once when none is running. */
export async function settleCompaction(sessionId: string, maxMs = COMPACTION_HOLD_MAX_MS): Promise<void> {
  const hold = holds.get(sessionId);
  if (!hold) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([hold, new Promise<void>((resolve) => { timer = setTimeout(resolve, maxMs); })]);
  if (timer) clearTimeout(timer);
}
