/**
 * Whether a chat's last write reached the disk.
 *
 * A failed write is logged and the chat goes on from memory
 * (server/session-helpers.ts), so whoever forgets a turn "once its chat is
 * saved" must ask here: waiting for the save to be over says nothing about it.
 * The next write that lands holds the whole chat, and settles it.
 */
const failed = new Map<string, Array<() => void>>();

/** SessionStore.save tells, for every way a chat is written. */
export function chatWritten(sessionId: string): void {
  const waiting = failed.get(sessionId) ?? [];
  failed.delete(sessionId);
  for (const settled of waiting) settled();
}
export function chatWriteFailed(sessionId: string): void {
  if (!failed.has(sessionId)) failed.set(sessionId, []);
}

/** `then` runs now, or, when the chat's last write failed, once one lands. */
export function onceChatWritten(sessionId: string, then: () => void): void {
  const waiting = failed.get(sessionId);
  if (waiting) waiting.push(then);
  else then();
}
