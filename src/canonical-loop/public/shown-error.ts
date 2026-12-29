/**
 * A canonical `error` event as a person reads it, in the live chat, a replay
 * to a reconnecting device and a worker's progress line alike. An error that
 * has words for a person (`userMessage`, ../turn-loop/unreachable-provider.ts) is
 * shown in them; any other as its code and message. `code` is set when the
 * text does not start with it, for code that branches on it.
 */
export function shownError(body: unknown, max = 240): { message: string; code?: string } {
  const b = (body ?? {}) as { code?: unknown; message?: unknown; userMessage?: unknown };
  const code = typeof b.code === "string" ? b.code : "error";
  if (typeof b.userMessage === "string" && b.userMessage) return { message: b.userMessage, code };
  const message = typeof b.message === "string" ? b.message : "(no message)";
  return { message: `${code}${message ? `: ${message.slice(0, max)}` : ""}` };
}
