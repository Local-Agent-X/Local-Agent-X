/** The record a user row is saved with (sent-by.ts), from who sent the message. */
import type { SentBy } from "../sent-by.js";
import type { TurnStarter } from "./turn-starter.js";

/**
 * `sent`: the message as it was sent. `row`: the text its row holds, when that is
 * another: a note of the files sent with it was added, or `/discuss` taken off.
 * Left out for a command the app expanded, whose row is read back as it was typed
 * (slash-commands.ts userAuthoredRequest). Undefined when nobody is on record as
 * the sender, or which of it the owner typed is not known.
 */
export function sentByStarter(starter: TurnStarter | null | undefined, sent: string, row = sent): SentBy | undefined {
  if (!starter || (starter.who === "owner" && starter.unrecorded)) return undefined;
  if (starter.who === "other") return { who: "other" };
  if (starter.who === "app") {
    const typed = starter.typedParts ?? (starter.typedText ? [starter.typedText] : []);
    return { who: "app", ...(typed.length > 0 ? { parts: [...typed] } : {}) };
  }
  if (starter.composedByApp) return { who: "button" };
  const heard = starter.heard ? { heard: true as const } : {};
  if (starter.typedParts) return { who: "owner", parts: [...starter.typedParts], ...heard };
  return { who: "owner", ...(sent.includes(row.trim()) ? {} : { parts: [sent] }), ...heard };
}
