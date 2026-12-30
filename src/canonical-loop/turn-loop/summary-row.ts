// The row that stands in for the summarized head of an op's view: what it
// says, and how it is folded in front of the rows kept verbatim.
//
// The text is made ONCE, when the head is summarized, and kept with the pinned
// summary (compact-summary-cache.ts). Every later round folds the same bytes in
// front of a longer tail, so the view only ever grows at its end until the
// next summary, which is what a provider's prefix cache needs.

import type { CanonicalMessage } from "../contract-types.js";
import { opMessageRowToChatParam } from "../chat-runner/message-convert.js";
import { extractText } from "./content-extract.js";
import { recallMark } from "./recalled-text.js";

export interface SummaryBlock {
  text: string;
  /** The replaced rows as a recall cursor range, when any of them can be recalled. */
  range: { firstId: string; lastId: string } | null;
}

/**
 * The text that replaces `head`. With a summary it is the model's memory of
 * that stretch; without one (the summarizer failed and the view had to shrink)
 * it says the rows were omitted, and that nothing may be assumed about them.
 */
export function summaryBlock(
  head: CanonicalMessage[],
  recent: CanonicalMessage[],
  summary: string | null,
  carry: string,
  // recall confines reads to the caller's session; on a session-less op the
  // recall HINT line is suppressed (the range citation itself still lands).
  sessionBacked: boolean,
): SummaryBlock {
  // head rows always come from the raw op_messages replay (build-input.ts
  // rebuilds the view from readOpMessages every turn and never persists the
  // compacted view), so they are never prior compact-summary rows. The
  // `firstId:lastId` format is recall-tool's parseCursor range shape.
  const range = recallRange(head);
  const rangeTag = range ? `, range ${range.firstId}:${range.lastId}` : "";
  const hint = range && sessionBacked
    ? `[Full original messages retrievable via the recall tool with cursor="${range.firstId}:${range.lastId}"]\n`
    : "";
  // The summary is the model's memory, not a request: a summarized ask was
  // handled when it was made (or is on the task list), and the only live
  // message is the user's latest. Without saying so, a short reply ("yes")
  // after compaction got answered with the summary's asks — the model
  // re-answered a question from hours earlier (2026-09-27).
  const text = summary
    ? `[Earlier conversation auto-summarized to save context — ${head.length} messages${rangeTag}]\n` +
      `${summary}\n` +
      (recent.some(isAuthoredUserRow) ? "" : originalRequestLine(head)) +
      carry +
      hint +
      `[End of summary. It is your own memory of that stretch, not a message from the user: ` +
      `the asks in it were answered when they were made, or are on your task list. ` +
      `Respond only to the user's latest message, the last one below.]`
    : `[Earlier conversation OMITTED to fit the context window — ${head.length} messages${rangeTag}. ` +
      `No summary was available; do not assume what the omitted messages said.]\n` +
      originalRequestLine(head) +
      carry +
      (hint || `[They cannot be retrieved in this op.]\n`) +
      `[Your most recent messages follow.]`;
  return { text, range };
}

/**
 * The view: `block` in place of the head, then `recent` verbatim.
 *
 * Folded into a USER boundary row (no extra message → no adjacent-user
 * rejection, mirrors the situational-awareness digest). But when the tail
 * begins on an ASSISTANT turn-start (the long single-user op, where the head we
 * dropped held the only seed user row), that row must NOT be overwritten: doing
 * so strips its tool_calls and orphans the tool_result that follows. A
 * standalone user summary row is prepended instead — user→assistant is a valid
 * opener and restores the "first message is user" invariant that dropping the
 * seed breaks.
 */
export function withSummaryBlock(recent: CanonicalMessage[], block: SummaryBlock): CanonicalMessage[] {
  const anchor = recent[0];
  const range = { ...(block.range ? { summaryRange: block.range } : {}), summaryChars: block.text.length };
  if (anchor.role === "user") {
    const merged = `${block.text}\n\n${extractText(anchor.content)}`;
    const mergedAnchor: CanonicalMessage = {
      ...anchor,
      content: hasImages(anchor.content)
        ? { ...(anchor.content as Record<string, unknown>), text: merged, ...range }
        : { text: merged, ...range, ...recallMark(anchor.content) },
    };
    return [mergedAnchor, ...recent.slice(1)];
  }
  const summaryRow: CanonicalMessage = {
    messageId: `${SUMMARY_ROW_ID_PREFIX}${anchor.messageId}`,
    role: "user",
    content: { text: block.text, ...range },
  };
  return [summaryRow, ...recent];
}

/** The part of a row's text that is the summary folded into it, "" for a row that carries none. */
export function summaryTextIn(m: CanonicalMessage): string {
  const chars = (m.content as { summaryChars?: unknown } | null)?.summaryChars;
  return typeof chars === "number" ? extractText(m.content).slice(0, chars) : "";
}

const SUMMARY_ROW_ID_PREFIX = "compact-summary-";

/** A standalone summary row: it has no place in op_messages, so no turn index. */
export function isSummaryRow(m: CanonicalMessage): boolean {
  return m.messageId.startsWith(SUMMARY_ROW_ID_PREFIX);
}

// Nearest head rows that SURVIVE recall's projection — recall pages only rows
// opMessageRowToChatParam keeps (called here directly so this never drifts):
// nudges/control/empty rows are dropped, an unresolvable startId errors, and an
// unresolvable endId silently widens the range to end-of-transcript, so a
// dropped boundary row would emit a broken cursor. Null when nothing survives.
function recallRange(head: CanonicalMessage[]): { firstId: string; lastId: string } | null {
  const survives = (m: CanonicalMessage): boolean =>
    opMessageRowToChatParam({
      messageId: m.messageId,
      opId: "",
      turnIdx: m.turnIdx ?? 0,
      seqInTurn: m.seqInTurn ?? 0,
      role: m.role,
      content: m.content,
      createdAt: m.createdAt ?? "",
    }) !== null;
  let first = -1;
  for (let i = 0; i < head.length; i++) if (survives(head[i])) { first = i; break; }
  if (first === -1) return null;
  let last = head.length - 1;
  while (last > first && !survives(head[last])) last--;
  return { firstId: head[first].messageId, lastId: head[last].messageId };
}

/** Most of the original request an elision keeps verbatim. */
const ORIGINAL_REQUEST_MAX_CHARS = 4_000;

// An elided head can hold the op's ONLY user row — a long single-request task
// is one user message and then tool calls — and a model that loses it no
// longer knows what it was asked. A summary would have carried it; an elision
// carries it verbatim instead.
function originalRequestLine(head: CanonicalMessage[]): string {
  const first = head.find((m) => m.role === "user");
  const text = first ? extractText(first.content).trim() : "";
  if (!text) return "";
  const kept = text.length > ORIGINAL_REQUEST_MAX_CHARS
    ? `${text.slice(0, ORIGINAL_REQUEST_MAX_CHARS)}… [truncated]`
    : text;
  return `[The original request, verbatim:]\n${kept}\n`;
}

/** A row the user wrote, not a harness nudge (those carry a `kind`). */
function isAuthoredUserRow(m: CanonicalMessage): boolean {
  return m.role === "user" && !(m.content && typeof m.content === "object" && "kind" in m.content);
}

function hasImages(content: unknown): boolean {
  return (
    !!content &&
    typeof content === "object" &&
    Array.isArray((content as { images?: unknown }).images) &&
    (content as { images: unknown[] }).images.length > 0
  );
}
