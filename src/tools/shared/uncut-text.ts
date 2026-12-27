/**
 * Text an agent writes for someone else to read (a question with its buttons, a
 * brief for another chat, a note to another agent) reaches them whole or not at
 * all. A tool that shortened it told the agent nothing: a question ended mid-word
 * at 120 characters above a button that acted on the part nobody saw
 * (2026-12-26). A tool with a limit names it in its schema and refuses through
 * here, so the agent, who knows what matters in the text, does the shortening.
 *
 * Not for text the app itself quotes in a list or a log line, where a visible
 * "…" is right.
 */

export interface TextLimit {
  /** The argument as the agent knows it, e.g. `ask`. */
  name: string;
  value: unknown;
  max: number;
}

/** The argument's text, whole. */
export const uncutText = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** Names every argument over its limit, so one retry fixes them all; null when all fit. */
export function overLimitRefusal(limits: readonly TextLimit[]): string | null {
  const over = limits
    .map(({ name, value, max }) => ({ name, max, length: uncutText(value).length }))
    .filter(({ length, max }) => length > max)
    .map(({ name, length, max }) => `\`${name}\` is ${length} characters and the limit is ${max}`);
  if (over.length === 0) return null;
  return `Nothing was shown, sent or saved: ${over.join("; ")}. Text is never cut to fit, because the reader would not see the end. Shorten it, keeping what the reader needs, and call again.`;
}
