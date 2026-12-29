/**
 * Handler mode asks before a step that sends, buys or deletes, and a spoken
 * "yes" answers (docs/proposals/handler-mode.md item 8).
 *
 * Every other `computer` step in a drive turn runs on the user's spoken
 * command (index.ts driveSpeaksFor). While `handlerAsksFirst` is on (the
 * default), a step that commits something the user cannot take back asks
 * first, on the orb; off, the spoken command is the approval for these too
 * (the owner's choice, 2026-12-19).
 *
 * Two signals say a step commits, and either one asks:
 *  - the control it clicks, by the name the app gives it ("Send", "Buy now",
 *    "Delete"): a fact from the app, through `control: "<name>"`;
 *  - `commits` on the call: the model's own word for what the step does
 *    ("send the email to Sam"), which also covers a keyboard shortcut or a
 *    pixel click that names no control.
 * One extra question costs the user a "yes"; a missed one sends.
 */
import { getRuntimeConfig } from "../config.js";
import { listedAnswer } from "./spoken-answers.js";
import { shownName } from "../tool-execution/card-words.js";
import { isDriveTurn } from "./turn-surface.js";

const CLICKS = new Set(["click", "double_click"]);

/** Control names that commit: the whole name, once its shortcut hint is off. */
const COMMITTING_NAME = new RegExp(
  "^(send|send now|send email|send message|reply|reply all|forward|post|" +
  "buy|buy now|purchase|pay|pay now|place order|place your order|complete order|complete purchase|" +
  "confirm order|confirm purchase|confirm payment|submit order|check out|checkout|proceed to checkout|subscribe|" +
  "delete|delete forever|delete permanently|permanently delete|empty trash|empty recycle bin|delete all)$",
);

/** A control's name as the matcher reads it: lower case, without a trailing
 *  shortcut hint ("Send (Ctrl+Enter)", "Delete\tDel") or punctuation. */
function plainName(name: string): string {
  return name.toLowerCase().replace(/\(.*?\)|\t.*$/g, " ").replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
}

/** Does clicking a control of this name send, buy or delete? */
export function namesACommit(name: string): boolean {
  return COMMITTING_NAME.test(plainName(name));
}

const oneLine = (text: string, max: number): string => text.replace(/\s+/g, " ").trim().slice(0, max);

/** The question for a `computer` call that commits, or null for one that does not. */
export function commitQuestion(args: Record<string, unknown>): string | null {
  const commits = typeof args.commits === "string" ? oneLine(args.commits, 120).replace(/[.?!]+$/, "") : "";
  if (commits) return `Should I ${commits.charAt(0).toLowerCase()}${commits.slice(1)}?`;
  const control = typeof args.control === "string" ? oneLine(args.control, 80) : "";
  if (control && CLICKS.has(String(args.action)) && namesACommit(control)) return `Should I click “${shownName(control)}”?`;
  return null;
}

/** The question a drive turn's call puts to the user before it runs; null when
 *  it runs on the spoken command alone. */
export function driveAsksFirst(sessionId: string | undefined, toolName: string, args: Record<string, unknown>, asks = getRuntimeConfig().handlerAsksFirst !== false): string | null {
  if (!asks || toolName !== "computer" || !isDriveTurn(sessionId)) return null;
  return commitQuestion(args);
}

const YES = /^(yes|yeah|yep|yup|ya|sure|ok|okay|do it|go ahead|go for it|confirm|confirmed|correct|please do|send it|buy it|delete it|yes please|yes do it|yes go ahead|yes send it|yes buy it|yes delete it|ok do it|okay do it)$/;

/** A number, or an accent or vowel sign written as its own character: something
 *  more than a yes. U+FE0E and U+FE0F only pick how an emoji is drawn. */
const SAYS_MORE = /\p{N}|(?![\uFE0E\uFE0F])\p{M}/u;

/** A spoken answer that is a plain yes and nothing more. "Yes, but change the
 *  subject" is not one: it goes to the turn as words, and the step waits.
 *  English here, the other languages by their lists (spoken-answers.ts). */
export function spokenYes(text: string): boolean {
  if (listedAnswer(text) === "yes") return true;
  if (SAYS_MORE.test(text)) return false;
  return YES.test(text.toLowerCase().replace(/[^\p{L}\s]/gu, " ").replace(/\s+/g, " ").trim());
}
