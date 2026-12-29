/**
 * Who wrote a past message that stands in the user's role, for everything that
 * indexes, recalls or reads one: from the record on its row (sent-by.ts), never
 * from its text. A row with no record has no sender here and reads as it always
 * has, as the user's. What the user pasted is a kind of its own: they sent it, and
 * did not write it.
 *
 * The indexed text does not say it. A chunk keeps the words of the message as
 * they are, so a search finds them as before, its vector is of the words alone,
 * and a record that arrives later changes the chunk's metadata without embedding
 * it again. Who sent it is said where the text is shown to a model.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { stripHarnessScaffolding } from "../sanitize.js";
import { sentByOf } from "../sent-by.js";
import { pastedTextOf, pastesIn } from "../session/typed-parts.js";
import type { ChunkMetadata, MessageSender } from "./types.js";

type Span = [start: number, end: number];

/** What the owner did not write in `content`, and who did; undefined when it is
 *  all the owner's, its row has no record, or a piece they sent is not found in
 *  it: their words must never read as the app's. */
export function senderOf(row: ChatCompletionMessageParam, content: string): MessageSender | undefined {
  const record = sentByOf(row);
  if (!record) return undefined;
  const own: Span[] = [];
  const pasted: Span[] = [];
  /** A stretch the owner sent: theirs, but for the pastes marked in its text. */
  const sent = (start: number, end: number) => {
    let from = start;
    for (const paste of closedPastes(content.slice(start, end))) {
      own.push([from, start + paste.start]);
      pasted.push([start + paste.start, start + paste.end]);
      from = start + paste.end;
    }
    own.push([from, end]);
  };
  let from = 0;
  for (const part of record.parts ?? []) {
    if (!part.trim()) continue;
    const paste = pastedTextOf(part);
    const found = placeOf(part, content, from) ?? (paste === null ? undefined : placeOf(paste, content, from));
    if (!found) return undefined;
    if (paste === null) sent(...found); else pasted.push(found);
    from = found[1];
  }
  if (record.who === "owner") {
    if (!record.parts) sent(0, content.length);
    // A paste marked in the text and claimed by no piece, as an older page sends one.
    const claimed = [...own, ...pasted];
    for (const { start, end } of closedPastes(content)) if (!claimed.some(([s, e]) => s < end && start < e)) pasted.push([start, end]);
  }
  return sender(content, record.who === "owner" ? "app" : record.who, own, pasted);
}

/** Pastes with both their tags: a tag nothing closes may be the owner's own words. */
const closedPastes = (text: string) => pastesIn(text).filter((paste) => paste.closed);

/** The owner's own words in `row`, piece by piece, its pastes left out; all of a
 *  row with no record. */
export function ownWordsOf(row: ChatCompletionMessageParam & { content: string }): string[] {
  const record = sentByOf(row);
  if (!record) return [row.content];
  const pieces = record.parts ?? (record.who === "owner" ? [row.content] : []);
  return pieces.filter((piece) => pastedTextOf(piece) === null).flatMap((piece) => {
    const pastes = closedPastes(piece);
    return [...pastes.map((paste, i) => piece.slice(pastes[i - 1]?.end ?? 0, paste.start)), piece.slice(pastes.at(-1)?.end ?? 0)];
  });
}

/** Where `part` stands in `content` from `from` on: as it was sent, or as the
 *  indexer cleans a message (sanitize.ts stripHarnessScaffolding), which can leave
 *  nothing of it. */
function placeOf(part: string, content: string, from: number): Span | undefined {
  for (const words of [part.trim(), stripHarnessScaffolding(part)]) {
    const at = content.indexOf(words, from);
    if (at >= 0) return [at, at + words.length];
  }
  return placeWithTagsBroken(part.trim(), content, from);
}

/** The page breaks a paste's own tag where it stands inside a paste, so one of the
 *  two may hold it broken: compared with both broken, as piecesStandIn does. */
function placeWithTagsBroken(part: string, content: string, from: number): Span | undefined {
  const TAG = /<(?=\/?pasted_content)/gi;
  if (!/<\s?\/?pasted_content/i.test(part)) return undefined;
  const added = [...content.matchAll(TAG)].map((tag, i) => tag.index + i + 1);
  const real = (place: number) => place - added.filter((space) => space < place).length;
  const words = part.replace(TAG, "< ");
  const broken = content.replace(TAG, "< ");
  for (let at = broken.indexOf(words); at >= 0; at = broken.indexOf(words, at + 1)) {
    if (real(at) >= from) return [real(at), real(at + words.length)];
  }
  return undefined;
}

/** The record of a message, or undefined when all of it is the owner's. */
function sender(content: string, by: MessageSender["by"], own: Span[], pasted: Span[]): MessageSender | undefined {
  const inOrder = (spans: Span[]) => spans.filter(([start, end]) => content.slice(start, end).trim()).sort((a, b) => a[0] - b[0]);
  const spans = { own: inOrder(own), pasted: inOrder(pasted) };
  const whole: MessageSender = {
    by, chars: content.length, ...(spans.own.length > 0 ? { own: spans.own } : {}), ...(spans.pasted.length > 0 ? { pasted: spans.pasted } : {}),
  };
  if (splitBySender(content, whole).rest) return whole;
  const { by: _nobody, ...ofTheOwner } = whole;
  return spans.pasted.length > 0 ? ofTheOwner : undefined;
}

/** `from` for the first `length` characters of its message. */
export function senderOfStart(content: string, from: MessageSender | undefined, length: number): MessageSender | undefined {
  if (!from) return undefined;
  const start = (spans: Span[] = []) => spans.filter(([at]) => at < length).map(([at, end]): Span => [at, Math.min(end, length)]);
  return sender(content.slice(0, length), from.by, start(from.own), start(from.pasted));
}

/** The owner's words in `content`, what they pasted, and the rest. */
export function splitBySender(content: string, sender: MessageSender): { own: string; pasted: string; rest: string } {
  const of = { own: [] as string[], pasted: [] as string[], rest: [] as string[] };
  const spans = [
    ...(sender.own ?? []).map((span) => ({ span, kind: "own" as const })),
    ...(sender.pasted ?? []).map((span) => ({ span, kind: "pasted" as const })),
  ].sort((a, b) => a.span[0] - b.span[0]);
  let from = 0;
  for (const { span: [start, end], kind } of spans) {
    of.rest.push(content.slice(from, start));
    of[kind].push(content.slice(start, end));
    from = end;
  }
  of.rest.push(content.slice(from));
  const joined = (pieces: string[]) => pieces.map((p) => p.trim()).filter(Boolean).join("\n");
  return { own: joined(of.own), pasted: joined(of.pasted), rest: joined(of.rest) };
}

/** The sender in a chunk's stored metadata. */
export function senderInMetadata(metadata: string | null | undefined): MessageSender | undefined {
  if (!metadata) return undefined;
  try { return (JSON.parse(metadata) as ChunkMetadata).sender; } catch { return undefined; }
}

const PASTED = "pasted by the user, not written by them";
const NAMED: Record<NonNullable<MessageSender["by"]>, string> = {
  app: "sent by the app, not the user",
  other: "sent by someone else, not the user",
  button: "chosen by the user with a button",
};

/** What stands in `content` that its owner did not write, each part with what is said of it. */
export function othersParts(content: string, sender: MessageSender): Array<{ label: string; words: string }> {
  const { pasted, rest } = splitBySender(content, sender);
  return [
    ...(pasted ? [{ label: PASTED, words: withoutSpeakerMarks(pasted) }] : []),
    ...(rest && sender.by ? [{ label: NAMED[sender.by], words: withoutSpeakerMarks(rest) }] : []),
  ];
}

/** Words that are not the owner's, as they are shown: a line of them that opens
 *  as a transcript's does ("[user] …") would read as that speaker's, so its mark
 *  is broken. The stored and indexed text keeps it. */
export const withoutSpeakerMarks = (words: string): string =>
  words.replace(/^([^\S\n]*\[)(?=(?:user|assistant|agent|system|tool|sent by|chosen by|pasted by)\b)/gim, "$1 ");

/** The same said of the whole message, where only a part may be theirs. */
export function aboutSender(sender: MessageSender): string {
  const labels = [...(sender.pasted ? [PASTED] : []), ...(sender.by ? [NAMED[sender.by]] : [])];
  return labels.map((label) => (sender.own || labels.length > 1 ? `partly ${label}` : label)).join(", ");
}

/** A user-role message as a transcript shows it to a model: `[user] …` for the
 *  owner's words, and the rest under its own mark. `cut` shortens each part. */
export function markedMessage(content: string, sender: MessageSender | undefined, cut = (words: string): string => words): string {
  if (!sender) return `[user] ${cut(content)}`;
  const { own } = splitBySender(content, sender);
  return [...(own ? [`[user] ${cut(own)}`] : []), ...othersParts(content, sender).map(({ label, words }) => `[${label}] ${cut(words)}`)].join("\n");
}

const SUMMARY_LINE: Record<NonNullable<MessageSender["by"]> | "pasted", string> = {
  pasted: "- Pasted by the user (not written by them): ",
  app: "- App (not the user): ", other: "- Someone else (not the user): ", button: "- User, with a button: ",
};

/** A user-role message as a session summary lists it, each piece cut to `max`
 *  after `shown` made it fit to show (a credential masked: half of one is not recognizable). */
export function summaryLines(content: string, sender: MessageSender | undefined, max: number, shown = (words: string): string => words): string {
  if (!sender) return `- User: ${shown(content).slice(0, max)}`;
  const { own, pasted, rest } = splitBySender(content, sender);
  const line = (start: string, words: string): string => `${start}${shown(words).replace(/\s+/g, " ").slice(0, max)}`;
  return [
    ...(own ? [`- User: ${shown(own).slice(0, max)}`] : []),
    ...(pasted ? [line(SUMMARY_LINE.pasted, pasted)] : []),
    ...(rest && sender.by ? [line(SUMMARY_LINE[sender.by], rest)] : []),
  ].join("\n");
}

/** A line summaryLines wrote for words that are not the owner's. */
export const isOthersSummaryLine = (line: string): boolean => Object.values(SUMMARY_LINE).some((start) => line.startsWith(start));
