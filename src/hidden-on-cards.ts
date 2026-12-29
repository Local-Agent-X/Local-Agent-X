/**
 * What no approval card may show: the pasted passwords a chat's calls use
 * (tool-execution/pasted-secret-gate.ts), as they stand in a call, plain or
 * encoded. Kept for the session, in memory only, since a call can raise more than
 * one card and each is built by another gate. The approval manager takes them out
 * of every card and of its record; a gate that writes its own text about the call
 * does too. It holds nothing a tool runs with.
 */
const HIDDEN = "••••••";
const MAX_SESSIONS = 256;
const hidden = new Map<string, Set<string>>();

export function hideOnCards(sessionId: string, texts: readonly string[]): void {
  if (texts.length === 0) return;
  const all = hidden.get(sessionId) ?? new Set<string>();
  for (const text of texts) if (text) all.add(text);
  hidden.delete(sessionId);
  hidden.set(sessionId, all);
  if (hidden.size > MAX_SESSIONS) hidden.delete(hidden.keys().next().value!);
}

/** What is hidden in `fromId` is in the words handed to `toId`, so it is hidden there
 *  too, from its first card on (session/passed-on-protections.ts). */
export function passOnHidden(fromId: string, toId: string): void {
  hideOnCards(toId, [...(hidden.get(fromId) ?? [])]);
}

/** `shown`, a text or anything made of them, without what is hidden in this session. */
export function withoutHidden<T>(sessionId: string, shown: T): T {
  const secrets = [...(hidden.get(sessionId) ?? [])].sort((a, b) => b.length - a.length);
  if (secrets.length === 0) return shown;
  const hide = (value: unknown): unknown => {
    if (typeof value === "string") return secrets.reduce((text, secret) => text.replaceAll(secret, HIDDEN), value);
    if (Array.isArray(value)) return value.map(hide);
    return value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, v]) => [key, hide(v)])) : value;
  };
  return hide(shown) as T;
}

/** Does `text` hold any of it? */
export function holdsHidden(sessionId: string, text: string): boolean {
  return [...(hidden.get(sessionId) ?? [])].some((secret) => text.includes(secret));
}
