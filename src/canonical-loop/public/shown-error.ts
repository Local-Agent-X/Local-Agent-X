/**
 * A canonical `error` event as a person reads it, in the live chat, a replay
 * to a reconnecting device and a worker's progress line alike. An error that
 * has words for a person (`userMessage`, ../turn-loop/unreachable-provider.ts) is
 * shown in them; any other as its code and message. `code` is set when the
 * text does not start with it, for code that branches on it. `othersMessage`
 * is set when the text is the owner's alone (their servers and addresses): what
 * anyone else is shown in its place.
 */
export function shownError(body: unknown, max = 240): { message: string; code?: string; othersMessage?: string } {
  const b = (body ?? {}) as { code?: unknown; message?: unknown; userMessage?: unknown; othersMessage?: unknown };
  const code = typeof b.code === "string" ? b.code : "error";
  const others = typeof b.othersMessage === "string" ? { othersMessage: b.othersMessage } : {};
  if (typeof b.userMessage === "string" && b.userMessage) return { message: b.userMessage, code, ...others };
  const message = typeof b.message === "string" ? b.message : "(no message)";
  return { message: `${code}${message ? `: ${message.slice(0, max)}` : ""}`, ...others };
}
