/**
 * The system rows a chat opens on: the only copy the model has of what came
 * before. A handoff brief (routes/sessions-fork.ts) is carried forward beside
 * the summary, and is also a file the row names. Any other is an earlier
 * summary, which the next summary takes in and replaces.
 */
import { readFileSync, statSync } from "node:fs";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { isCompactionSummaryText } from "../types.js";
import { LOCAL_SUMMARY_BUDGET } from "./summary-budget.js";

/** The length a brief is carried at when the model's window is not known. */
export const DEFAULT_CARRY_CHARS = LOCAL_SUMMARY_BUDGET.transcriptChars / 2;

const isBrief = (m: ChatCompletionMessageParam): boolean =>
  typeof m.content === "string" && m.content.startsWith("[HANDOFF from the chat ");

/** How many system rows a transcript opens on. */
export function leadingSystemRows(messages: ChatCompletionMessageParam[]): number {
  const first = messages.findIndex((m) => m.role !== "system");
  return first === -1 ? messages.length : first;
}

export function splitOpeningBriefs(messages: ChatCompletionMessageParam[]): { briefs: ChatCompletionMessageParam[]; rest: ChatCompletionMessageParam[] } {
  const lead = leadingSystemRows(messages);
  return { briefs: messages.slice(0, lead).filter(isBrief), rest: messages.filter((m, i) => i >= lead || !isBrief(m)) };
}

/** What a checkpoint's summary is sent under (checkpoint-history.ts). */
export const CHECKPOINT_SUMMARY_HEADER = "[Earlier in this conversation]\n";

/** An earlier summary without the header and footer it was saved between, so
 *  summaries never nest. */
export function earlierSummaryText(content: string): string {
  if (content.startsWith(CHECKPOINT_SUMMARY_HEADER)) return content.slice(CHECKPOINT_SUMMARY_HEADER.length);
  const isWrapped = content.startsWith("[CONTINUED FROM ") || isCompactionSummaryText(content);
  return !isWrapped ? content : content.replace(/^\[[^\n]*\n/, "").replace(/\n\[END [^\n]*$/, "");
}

/** A checkpoint's summary without the briefs it carries in front of its own
 *  words. Each is found by its end, which a cut keeps (cutOpeningRow). */
export function withoutCarriedBriefs(summary: string, briefs: ChatCompletionMessageParam[]): string {
  let own = summary;
  for (const brief of briefs) {
    const end = String(brief.content).slice(-200);
    const at = own.indexOf(end);
    if (at !== -1) own = own.slice(at + end.length);
  }
  return own.trim();
}

export function isNothingNotable(summary: string): boolean {
  return /^\s*NOTHING_NOTABLE\s*$/i.test(summary);
}

/** An opening row in about `maxChars`, saying what was left out: a brief keeps
 *  its beginning and end and names its file, an earlier summary its newest part. */
export function cutOpeningRow(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (!isBrief({ role: "system", content: text })) {
    const newest = lastChars(text, Math.max(0, maxChars - 80));
    return `[The first ${text.length - newest.length} characters of this earlier summary are left out.]\n${newest}`;
  }
  const path = briefRow(text)?.path;
  const where = !path ? "" : fileSize(path) === null ? ` Its file, ${path}, is no longer there.` : ` The brief's file is ${path}: read it before relying on what is missing here.`;
  const note = (n: number) => `\n[${n} characters of this brief are left out here.${where}]\n`;
  const kept = Math.max(0, maxChars - note(text.length).length);
  const head = firstChars(text, Math.ceil(kept / 2));
  const tail = lastChars(text, Math.floor(kept / 2));
  // A brief cut before has its note in the middle, which goes with this cut.
  const before = Number(/\n\[(\d+) characters of this brief are left out here\./.exec(text)?.[1] ?? 0);
  return head + note(text.length - head.length - tail.length + before) + tail;
}

/** At most `n` characters from either end, never half of a surrogate pair. */
const firstChars = (text: string, n: number): string => text.slice(0, n).replace(/[\uD800-\uDBFF]$/, "");
const lastChars = (text: string, n: number): string => text.slice(text.length - n).replace(/^[\uDC00-\uDFFF]/, "");

/** A brief as Compact and Continue save it. Cut only while its file still
 *  holds all of it: otherwise the row is the last copy, and stays whole. */
export function briefToSave(m: ChatCompletionMessageParam): ChatCompletionMessageParam {
  const text = m.content as string;
  const brief = text.length > DEFAULT_CARRY_CHARS ? briefRow(text) : null;
  return brief && fileHolds(brief.path, brief.body) ? { role: "system", content: cutOpeningRow(text, DEFAULT_CARRY_CHARS) } : m;
}

/** The file a brief's row names, and the brief itself. The path is what follows
 *  the first closing words after the title: sessions-fork.ts writes titles
 *  without the quote those begin with, so nothing in a title reads as them. */
function briefRow(text: string): { path: string; body: string } | null {
  const row = /^\[HANDOFF from the chat "[\s\S]*?" — the brief below is where this work stands; it is also at ([^\n]+)\]\n([\s\S]*)\n\[END HANDOFF\]$/.exec(text);
  return row && { path: row[1], body: row[2] };
}

function fileSize(path: string): number | null {
  try {
    const stat = statSync(path);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null; // moved, deleted or out of reach: the callers say or keep what that means
  }
}

/** Whether the file is exactly `body`. One of another size is not read. */
function fileHolds(path: string, body: string): boolean {
  if (fileSize(path) !== Buffer.byteLength(body)) return false;
  try {
    return readFileSync(path, "utf-8") === body;
  } catch {
    return false; // it cannot be read, so it is no copy to rely on
  }
}
