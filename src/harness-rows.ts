/**
 * Which transcript rows are the HARNESS talking, not the user.
 *
 * A nudge is `role:"user"` because that is the only role every provider treats
 * as an instruction to obey on the next turn. That role is a wire-format
 * convenience and nothing more — the person never said it. Until now the
 * harness resolved the tension by DROPPING nudges when the turn was saved, so
 * the model that was told "you claimed the cleanup was done, prove it" saw no
 * trace of that instruction on the next message, and the user saw three replies
 * answering a question that wasn't in their transcript (live 2026-09-15).
 *
 * Keeping them means every consumer must be able to tell the two apart. There
 * are seven: the chat UI, the progressive loader, retract-last-turn, memory
 * pair extraction, the memory index sync, session export, and fork. A row whose
 * origin is only knowable by matching its prose is a row every one of those
 * gets to guess about — which is what the prefix list in
 * stripEphemeralMessages already was, and it drifted from its sibling copy in
 * the progressive loader.
 *
 * So: one flag, set once where op rows become session rows, read everywhere
 * that asks "did the user say this?".
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";

/** What the harness wrote a row for. Extend when a new kind appears; every
 *  consumer below keys on the flag's PRESENCE, so a new kind is hidden from
 *  users and memory by default rather than leaking until someone notices. */
/** "context": what a chat the app opened is about (the inbox item a reply
 *  answers, src/inbox/reply.ts), saved before the user's first message. */
/** "cutoff": the reasoning of a reply the user's mid-turn message stopped
 *  (canonical-loop/turn-loop/inject-drain.ts). Stored like the others, but it
 *  is the model's own words, so it goes to the model as its own turn
 *  (modelRoleOfRow). */
/** "search": what the model searched for on its provider's own servers, stated
 *  after the step that searched. Only ever in the model's view, never stored
 *  (canonical-loop/turn-loop/search-record-rows.ts). */
export type HarnessRowKind = "nudge" | "recall" | "digest" | "completion" | "context" | "cutoff" | "search";
const KINDS: ReadonlySet<string> = new Set<HarnessRowKind>(["nudge", "recall", "digest", "completion", "context", "cutoff", "search"]);

/** True for a `kind` an op row may carry to mark it as a harness row. */
export function isHarnessRowKind(kind: unknown): kind is HarnessRowKind {
  return typeof kind === "string" && KINDS.has(kind);
}

/**
 * The role an op row is sent to the model as. Every row keeps its stored role
 * except a "cutoff" row, which is sent as an assistant turn. As a user
 * message, the model's own reasoning was refused by Anthropic's classifier on
 * every try, and so was every later message in the chat; the same text as an
 * assistant turn was answered (replayed 2026-12-14, two tries per variant).
 * Text is the one turn content every provider takes from either role, so
 * this holds for all of them.
 */
export function modelRoleOfRow<R extends string>(role: R, content: unknown): R | "assistant" {
  const kind = content && typeof content === "object" ? (content as { kind?: unknown }).kind : undefined;
  return role === "user" && kind === "cutoff" ? "assistant" : role;
}

/** The kinds of row the harness writes while a request is being worked on. */
export type MidLoopRowKind = "nudge" | "digest" | "completion" | "search";

/**
 * True for the content of an op row the harness wrote while a request was
 * being worked on: a nudge (turn-loop/nudges.ts), the situational digest
 * (turn-loop/digest-row.ts), a worker's report (turn-loop/worker-reports.ts)
 * or the record of a provider's searches (turn-loop/search-record-rows.ts).
 * It wears the user's role, but the request it sits in runs on across it.
 */
export function isMidLoopRow(content: unknown): content is { kind: MidLoopRowKind } {
  const kind = content && typeof content === "object" ? (content as { kind?: unknown }).kind : undefined;
  return kind === "nudge" || kind === "digest" || kind === "completion" || kind === "search";
}

type Tagged = ChatCompletionMessageParam & { _harness?: HarnessRowKind };

export function markHarnessRow<T extends ChatCompletionMessageParam>(row: T, kind: HarnessRowKind): T {
  (row as Tagged)._harness = kind;
  return row;
}

/** True when the harness wrote this row, whatever role it wears. */
export function isHarnessRow(row: ChatCompletionMessageParam | undefined | null): boolean {
  return !!row && (row as Tagged)._harness !== undefined;
}

export function harnessRowKind(row: ChatCompletionMessageParam): HarnessRowKind | undefined {
  return (row as Tagged)._harness;
}

type AppWritten = ChatCompletionMessageParam & { _appWritten?: true };

/**
 * Marks an assistant row the app put in the chat: a finished worker's report,
 * a hand-off, another agent's words in a room. The chat's own agent never said
 * it, so a gate that reads what the agent asked must not take it for that
 * (tool-execution/chat-consent.ts). Set where the row is written.
 *
 * Not a harness row: the user reads it, and it is searched and recalled as any
 * reply is. The model is sent its text and never the mark, which an op row
 * carries beside its content (canonical-loop/types.ts OpMessageRow).
 */
export function markAppWritten<T extends ChatCompletionMessageParam>(row: T): T {
  (row as AppWritten)._appWritten = true;
  return row;
}

/** True when the app wrote this row, or part of it: two assistant rows joined
 *  for the providers (providers/sanitize.ts) keep the mark of either. */
export function isAppWritten(row: ChatCompletionMessageParam): boolean {
  return (row as AppWritten)._appWritten === true;
}

type Copied = ChatCompletionMessageParam & { _repeats?: number };

/** Marks a reply as the nth copy in a row of one before it, so the chat's next
 *  message shows the model the loop collapsed too
 *  (canonical-loop/turn-loop/repeated-steps.ts). */
export function markCopiedReply<T extends ChatCompletionMessageParam>(row: T, repeats: number): T {
  if (repeats > 0) (row as Copied)._repeats = repeats;
  return row;
}

export function copiedReplyCount(row: ChatCompletionMessageParam): number {
  return (row as Copied)._repeats ?? 0;
}

/** The user's own turns — what a human would call "the conversation". */
export function userAuthoredRows(rows: readonly ChatCompletionMessageParam[]): ChatCompletionMessageParam[] {
  return rows.filter((row) => !isHarnessRow(row));
}
