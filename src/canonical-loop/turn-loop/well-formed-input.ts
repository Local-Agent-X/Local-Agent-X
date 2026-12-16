/**
 * What a turn sends a model is well-formed text: no lone UTF-16 surrogate.
 *
 * Text gets cut by code-unit count all over the harness (a page element's
 * label at 80, a dialog message at 200, a log tail), and a cut that lands
 * between the two halves of an emoji leaves half a character. JSON.stringify
 * writes it as a bare `\ud83d`, which Anthropic's parser refuses ("unexpected
 * end of hex escape") and other providers' parsers may refuse or mangle. One
 * such row in history fails every later turn the same way: a habit-tracker
 * walkthrough died on a button labelled "Today 🔥" cut after its high
 * surrogate (2026-12-16).
 *
 * The repair is here, on the one call every provider's turn goes through
 * (model-call.ts → adapter.runTurn), so no truncation site anywhere needs to
 * know about it. A lone surrogate becomes U+FFFD, the same thing a UTF-8
 * encoder writes for it. The input that is committed is left as it was; only
 * the copy handed to the adapter is repaired, and it is repaired the same way
 * every turn, so a conversation's cached prefix stays byte-stable.
 */
import type { TurnInput } from "../adapter-contract.js";

/** `value` with every string in it well-formed. Returns the same object when
 *  nothing needed repair, so the common case copies nothing. */
export function wellFormedDeep<T>(value: T): T {
  if (typeof value === "string") return (value.isWellFormed() ? value : value.toWellFormed()) as T;
  if (Array.isArray(value)) {
    let out: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const next = wellFormedDeep(value[i]);
      if (next !== value[i]) (out ??= value.slice())[i] = next;
    }
    return (out ?? value) as T;
  }
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    let out: Record<string, unknown> | undefined;
    for (const [key, v] of Object.entries(value)) {
      const next = wellFormedDeep(v);
      if (next !== v) (out ??= { ...(value as Record<string, unknown>) })[key] = next;
    }
    return (out ?? value) as T;
  }
  return value;
}

/** The turn's input as the adapter may send it: history and tool schemas
 *  well-formed. Provider state is opaque to the loop and passes untouched. */
export function wellFormedTurnInput(input: TurnInput): TurnInput {
  const messages = wellFormedDeep(input.messages);
  const tools = wellFormedDeep(input.tools);
  const pendingRedirect = wellFormedDeep(input.pendingRedirect);
  if (messages === input.messages && tools === input.tools && pendingRedirect === input.pendingRedirect) return input;
  return { ...input, messages, tools, pendingRedirect };
}

/** The system prompt an adapter sends: the one it was built with, or the
 *  plain default when it was given none, well-formed. Every adapter reads its
 *  prompt through this, since the prompt is set when the adapter is built and
 *  does not travel in the turn's input. */
export function adapterSystemPrompt(systemPrompt: string | undefined): string {
  return wellFormedDeep(systemPrompt ?? "You are a helpful assistant.");
}
