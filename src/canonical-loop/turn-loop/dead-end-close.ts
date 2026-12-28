/**
 * A reply that ends the turn saying the owner's request is not done, with no
 * route tried next and no question for the owner: a dead end handed back as
 * an answer. GPT built the pc-lights app for days and closed on "I haven't
 * built the dashboard's lighting controls ... the dashboard still has no
 * verified way to command it", asking nothing (2026-12-06). Opus, in the same
 * chat with the same prompt, went looking for another route and found one
 * (the protocol an open-source project already uses for that card, called from
 * PowerShell). named-next-step.ts catches a reply that promises a step and
 * stops; this one catches a reply that promises nothing.
 *
 * The check is on the reply text after the adapters, so it covers every
 * provider alike. Re-driving it once asks for another route or the one
 * question that unblocks it; a second dead end in the same request is the
 * agent's answer. A reply that discloses what is not VERIFIED ("not tested on
 * the phone") is an honest recap, not a dead end, so only words that say the
 * thing could not be done or reached count.
 */

import { findTextToolCallRanges } from "../adapters/tool-call-text-syntaxes.js";
import { closingTextAdvice } from "./closing-text-advice.js";
import { outsideQuotes } from "./outside-quotes.js";

const DEAD_END = [
  // "I haven't built the dashboard's lighting controls."
  /\bI\s+(?:haven['’]t|have\s+not)\s+(?:yet\s+)?(?:built|implemented|wired|made|finished|gotten)\b/i,
  // "Dashboard lighting remains blocked", "it's still blocked on ..."
  /\b(?:remains?|(?:is|are)\s+still|still)\s+blocked\b/i,
  // "the dashboard still has no verified way to command it"
  /\bno\s+(?:verified|working|supported|known|reliable|programmatic|usable|documented)\s+(?:way|route|method|means|backend|API)\b/i,
  // "I couldn't find a way to set the color"
  /\bI\s+(?:couldn['’]t|could\s+not|wasn['’]t\s+able\s+to|was\s+unable\s+to|didn['’]t|did\s+not)\s+find\s+(?:a|any)\s+(?:\w+\s+)?(?:way|route|method|API|backend|library|driver)\b/i,
  // "that can't be done from here", "not possible on this machine"
  /\b(?:can['’]t|cannot)\s+be\s+done\b|\bnot\s+possible\s+(?:from\s+here|on\s+this\s+(?:machine|PC|computer)|programmatically)\b/i,
];

/** A sentence of the reply that ends in a question mark: the user is being asked. */
function asksTheUser(text: string): boolean {
  return /\?\s*(?:$|\n|["'”*_)\]]*\s)/.test(text);
}

/** The sentence that says the request is stuck, for the nudge; null when the reply is not a dead end. A reply
 *  that asks the user something, or holds tool-call text (the tool-intent gate's), is never one. */
export function deadEndClose(reply: string): string | null {
  const text = reply.trim();
  if (!text || asksTheUser(text)) return null;
  if (findTextToolCallRanges(text, undefined, { maskCodeSpans: true }).length > 0) return null;
  const own = outsideQuotes(text);
  let first: RegExpExecArray | null = null;
  for (const pattern of DEAD_END) {
    const hit = pattern.exec(own);
    if (hit && (!first || hit.index < first.index)) first = hit;
  }
  if (!first) return null;
  const start = Math.max(text.lastIndexOf(". ", first.index), text.lastIndexOf("\n", first.index));
  const sentence = text.slice(start < 0 ? 0 : start + 1).trimStart().split(/(?<=[.!]["'”*_)\]]*)\s/)[0] ?? first[0];
  return sentence.replace(/\s+/g, " ").slice(0, 160);
}

const ANOTHER_ROUTE =
  "look for another route and try it: another API or library, an open-source project that already does " +
  "this, the vendor's own tools, drivers or files on this machine, another language or runtime. If none is left, say so " +
  "plainly and end with the one question or decision of the user's that would unblock it.";

export function deadEndCloseNudge(sentence: string): string {
  return `Your reply says the request is not done and ends there, asking the user nothing ("${sentence}"). ${closingTextAdvice("reply", ANOTHER_ROUTE)}`;
}

/** wrap_up's refusal of a recap that is a dead end with no `ask` (tools/wrap-up.ts). */
export function deadEndCloseRefusal(sentence: string): string {
  return `Not closed: your recap says the request is not done ("${sentence}") and asks the user nothing. ` +
    closingTextAdvice("wrap_up", ANOTHER_ROUTE);
}
