/**
 * A manual compact holds the session's next turn until it finishes.
 *
 * Compacting (routes/chat/compact-route.ts) reads the chat, waits seconds for a
 * summary, then saves the chat with it. A turn that started in between would
 * send the long conversation again, and its save and the compact's could undo
 * each other. So a turn waits here, at the very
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

/** How many summaries a chat's own turn is making, at its start or between rounds. */
const summarizing = new Map<string, number>();

/** Run `work`, a turn's own shortening of the chat, with the chat known as being compacted. */
export async function whileCompacting<T>(sessionId: string | null | undefined, work: () => Promise<T>): Promise<T> {
  if (!sessionId) return work();
  summarizing.set(sessionId, (summarizing.get(sessionId) ?? 0) + 1);
  try {
    return await work();
  } finally {
    const left = summarizing.get(sessionId)! - 1;
    if (left > 0) summarizing.set(sessionId, left);
    else summarizing.delete(sessionId);
  }
}

/** True while the chat is being compacted, by hand or by its own turn. */
export function isCompacting(sessionId: string): boolean {
  return holds.has(sessionId) || summarizing.has(sessionId);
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
