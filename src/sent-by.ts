/**
 * Who wrote a message that stands in the user's role: the record on its row.
 *
 * While a turn runs its starter says it (session/turn-starter.ts). This keeps
 * the answer with the message, written when the row is, so it holds after a
 * reload, a restart or a stop. It rides on the message object, as a row's other
 * marks do (harness-rows.ts), because the history is copied and joined into new
 * objects on its way to a turn. The model is sent the text and never the record,
 * which an op row carries beside its content (canonical-loop/types.ts OpMessageRow).
 *
 * A row with no record was saved before there was one, or by a writer that does
 * not know: it reads as it always has, as the user's words, but proves nothing.
 * So the owner's own message carries a record too.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";

export interface SentBy {
  /** `button`: the owner sent it with a button whose words the page wrote.
   *  `app`: the app posted it. `other`: another person or agent sent it. */
  who: "owner" | "button" | "app" | "other";
  /** The pieces the owner typed, in order, where the row holds more than that.
   *  Absent, the owner typed all of an `owner` row and none of any other. */
  parts?: string[];
  /** Spoken: the text is what speech-to-text heard. */
  heard?: true;
  /** Joined from rows of which one had no record: what it says is no proof. */
  unproven?: true;
}

type Recorded = ChatCompletionMessageParam & { _sentBy?: unknown };
const WHO: ReadonlySet<unknown> = new Set<SentBy["who"]>(["owner", "button", "app", "other"]);

/** Put `by` on `row`; undefined leaves the row without a record. */
export function markSentBy<T extends ChatCompletionMessageParam>(row: T, by: SentBy | undefined): T {
  if (by) (row as Recorded)._sentBy = by;
  else delete (row as Recorded)._sentBy;
  return row;
}

/** The record on `row`. One that cannot be read says nothing of the owner's is
 *  in it: a row that was once recorded never falls back to counting whole. */
export function sentByOf(row: ChatCompletionMessageParam | undefined): SentBy | undefined {
  const by = (row as Recorded | undefined)?._sentBy as Partial<Record<keyof SentBy, unknown>> | null | undefined;
  if (by === undefined || row?.role !== "user") return undefined;
  const parts = by?.parts;
  const readable = by && WHO.has(by.who) && (parts === undefined || (Array.isArray(parts) && parts.every((p) => typeof p === "string")));
  return readable ? by as SentBy : { who: "other" };
}

/** What `row` holds of the owner's words, as its record says; all of it when it has none. */
function ownPieces(row: ChatCompletionMessageParam & { content: string }): string[] {
  const by = sentByOf(row);
  return by?.parts ?? (!by || by.who === "owner" ? [row.content] : []);
}

/** Record on `joined`, the texts of two rows made one for a provider, what the two say. */
export function joinSentBy<T extends ChatCompletionMessageParam>(joined: T, first: ChatCompletionMessageParam, second: ChatCompletionMessageParam): T {
  const both = [sentByOf(first), sentByOf(second)];
  if (!both.some(Boolean)) return markSentBy(joined, undefined);
  const parts = [first, second].flatMap((row) => ownPieces(row as ChatCompletionMessageParam & { content: string }));
  return markSentBy(joined, { who: "owner", parts, ...(both.every((by) => by && !by.unproven) ? {} : { unproven: true as const }) });
}
