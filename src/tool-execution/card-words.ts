/**
 * The words of a card every gate's question goes out with: whose request it
 * is, the fixed sentence of each floor reason, then what the gate wrote. The
 * sentences come first because a surface that shows less cuts from the end,
 * and a yes answers a floor only when its sentence was shown (owner-yes.ts
 * yesTo).
 *
 * A question said out loud always says the call itself, whole: a reason with
 * no call is not something a person can say yes to.
 */
import { floorLinesOf, type AskRecord } from "./owner-yes.js";

/** The most of a call that is said out loud beside a floor's sentences, or
 *  shown on Handler mode's orb: about twenty seconds. */
export const SPOKEN_CHARS = 300;

const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

export interface CardWords {
  context: string;
  /**
   * The question for a surface that holds one line (a spoken question, the
   * orb), set when a floor reason stands: every floor's sentence and what the
   * call does, whole. "" when that is too long to say, or the asker has no
   * such sentence for the call: that surface cannot take the yes, and the card
   * in the app does. Absent when no floor stands.
   */
  spoken?: string;
}

/** `action`: what the call does and to what, whole (approval-context.ts
 *  sayableAction, or the sentence of a gate that asks from inside its tool). */
export function cardWords(card: { asks: readonly AskRecord[]; context: string; action?: string; asker?: string }): CardWords {
  const floors = floorLinesOf(card.asks);
  const lead = [card.asker, ...floors].filter(Boolean).join(" ");
  const context = `${lead}${lead && card.context ? " " : ""}${card.context}`;
  if (floors.length === 0) return { context };
  const action = flat(card.action ?? "");
  const reasoned = flat(card.context).includes(action) ? flat(card.context) : `${flat(card.context)} ${action}`;
  const says = action && [reasoned, action].find((text) => text.length <= SPOKEN_CHARS);
  return { context, spoken: says ? `${lead} ${says}` : "" };
}
