/**
 * The words of a card every gate's question goes out with: whose request it
 * is, the fixed sentence of each floor reason, then what the gate wrote. The
 * sentences come first because a surface that shows less cuts from the end,
 * and a yes answers a floor only when its sentence was shown (owner-yes.ts
 * yesTo).
 *
 * A question said out loud always says the call itself, whole: a reason with
 * no call is not something a person can say yes to.
 *
 * Text that is not ours is made safe to show here too: `quotedName` for a name
 * a page or a service gave (it cannot close its quotes and go on in our voice),
 * `shownText` for everything a card or an inbox item says (nothing in it turns
 * the text around it or hides).
 */
import { floorLinesOf, type AskRecord } from "./owner-yes.js";

/** The most of a call that is said out loud beside a floor's sentences, or
 *  shown on Handler mode's orb: about twenty seconds. */
export const SPOKEN_CHARS = 300;

/** Characters that show as nothing and change how the text around them reads:
 *  what turns the reading direction, and control characters but line breaks and
 *  tabs. */
const DIRECTION = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const CONTROL = /[^\P{Cc}\n\t]/gu;
export const shownText = (text: string): string => text.replace(DIRECTION, "").replace(/\r\n?/g, "\n").replace(CONTROL, " ");

const HIDDEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/** Unicode's own double quotation marks, and the signs drawn like one. */
const DOUBLE_QUOTES = /["\u00AB\u00BB\u02BA\u02DD\u02EE\u05F4\u201C-\u201F\u2033\u2036\u275D\u275E\u2E42\u3003\u301D-\u301F\uFF02]|''|[\u2018\u2019]{2}/g;
const NAME_CHARS = 160;

/** Text of someone else's on one line, nothing hidden in it, and without a
 *  double quotation mark of its own. */
const oneLine = (text: string): string => flat(text.replace(HIDDEN, "").replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").replace(DOUBLE_QUOTES, "'"));

/** A name a page or a service gave. */
export function shownName(name: string): string {
  const line = oneLine(name);
  return line.length > NAME_CHARS ? `${line.slice(0, NAME_CHARS - 1)}…` : line;
}

/** The same in quotation marks, for a sentence of ours. */
export const quotedName = (name: string): string => `"${shownName(name)}"`;

/** What a file or a page says, in quotation marks. Over `max` it keeps its
 *  start and its end and says how much it leaves out. */
export function quotedText(text: string, max: number): string {
  const line = oneLine(text);
  return line.length <= max ? `"${line}"` : quotedEnds(line, line, line.length, max);
}

/** The same for a text of `length` characters of which only the start and the
 *  end were read. */
export function quotedEnds(start: string, end: string, length: number, max: number): string {
  const half = Math.floor(max / 2);
  const first = oneLine(start).slice(0, half), last = oneLine(end).slice(-half);
  return `"${first} […] ${last}" (${length - first.length - last.length} characters in the middle are not shown)`;
}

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
  const said = shownText(card.context);
  const context = `${lead}${lead && said ? " " : ""}${said}`;
  if (floors.length === 0) return { context };
  const action = flat(shownText(card.action ?? ""));
  const reasoned = flat(said).includes(action) ? flat(said) : `${flat(said)} ${action}`;
  const says = action && [reasoned, action].find((text) => text.length <= SPOKEN_CHARS);
  return { context, spoken: says ? `${lead} ${says}` : "" };
}
