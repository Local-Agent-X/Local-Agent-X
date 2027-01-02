/**
 * Who sent the message a chat's running turn is answering.
 *
 * A turn answers a message the owner sent (typed in the desktop app or on the
 * paired phone, spoken on a voice call, sent from the owner's own account on a
 * messaging bridge), or a message the app posted into the owner's chat (a
 * background task ended, a build wants a decision, another chat handed work
 * over), or someone else: another person a bridge lets through, or the agent
 * calling its own chat route. The gates that decide by who asked
 * (tool-execution/who-asked.ts) read it here.
 *
 * The app's turns are the owner's work, but not the owner speaking: only a
 * message the owner sent moves "since your last message" (ownerLastSpokeAt).
 *
 * Kept per session for exactly as long as the turn holds the session's slot
 * (turn-lock.ts): recorded with the slot held, forgotten when it is released.
 * A dispatch outside any recorded turn reads as null, and the gates treat
 * "nobody on record" as a reason to ask, never as the owner.
 *
 * Every turn's start is recorded here, typed, spoken or a caller's, so this is
 * also where a turn on a thread an approved caller wrote into (an app's or a
 * paired machine's, memory/synthetic-sessions.ts holdsCallerWrittenText) is
 * marked as reading outside content: it reads that caller's rows whoever
 * started it, and the mark lives in memory only, so the owner's first turn
 * there after a restart, typed or spoken, must not read as a clean chat.
 */
import type { MessagingChannelId } from "./channel-registry.js";
import { hasActiveTurn, onTurnRelease } from "./turn-lock.js";
import { learnedPieces } from "./learned-pieces.js";
import { holdsCallerWrittenText } from "../memory/synthetic-sessions.js";
import { recordExternalIngestion } from "../data-lineage/external.js";

export type TurnStarter =
  /** A message the owner sent. `composedByApp`: with a button whose words the
   *  page wrote. Only learnableParts and startedWithAppWords read it: to every
   *  gate the click is the owner speaking. `heard`: spoken, so its text is what
   *  speech-to-text made of it. Only a fact's label reads it (turnWasHeard): to every gate a
   *  spoken message is the owner's as a typed one is. `typedParts`: the pieces of
   *  it the owner typed, where the page wrote the rest (typed-parts.ts); absent,
   *  they typed all of it. Only learnableParts reads it. `unrecorded`: which of it
   *  they typed is not known, so its row gets no record and reads as one saved
   *  before there was any (sent-by-starter.ts). */
  | { who: "owner"; composedByApp?: true; heard?: true; typedParts?: readonly string[]; unrecorded?: true }
  /** A message the app posted into the owner's chat. `typedText`: the part of
   *  it the owner typed, when there is one (chat-ws/chat-handler.ts
   *  ChatFrameMeta.typedText), as memory may learn it. `typedParts`: its pieces, as
   *  the gates read them, where the page's text stood between them. The turn is still the app's to every gate. */
  | { who: "app"; typedText?: string; typedParts?: readonly string[] }
  /** `by` names the sender for a refusal: "a WhatsApp message from Sam (15555550123)".
   *  `peerId`: the sender is a peer this machine serves (another Agent X or an
   *  app on this computer the owner approved, mcp-serve/config.ts), and `by`
   *  is its label in the app's words and the name the owner confirmed
   *  (mcp-serve/peer-session.ts peerLabel), so a card may name it. Absent
   *  where `by` holds words the sender chose (a bridge contact's name).
   *  `peerTask`: that peer's `ask` task, so the work its turn hands on stops
   *  with it. Both travel on the turn's op (ops/types.ts OpStartedByOther). */
  | { who: "other"; by: string; peerId?: string; peerTask?: string };

export const OWNER_TURN: TurnStarter = Object.freeze({ who: "owner" });
export const OWNER_TURN_APP_WORDS: TurnStarter = Object.freeze({ who: "owner", composedByApp: true });
export const OWNER_TURN_HEARD: TurnStarter = Object.freeze({ who: "owner", heard: true });
export const APP_TURN: TurnStarter = Object.freeze({ who: "app" });

/** The starter of a turn that answers a message the owner sent, from the app's own
 *  page or a messaging channel. */
export function ownerTurn(sent: { composedByApp?: true; typedParts?: readonly string[]; heard?: true }): TurnStarter {
  if (sent.composedByApp) return OWNER_TURN_APP_WORDS;
  if (sent.typedParts) return { who: "owner", typedParts: sent.typedParts, ...(sent.heard ? { heard: true } : {}) };
  return sent.heard ? OWNER_TURN_HEARD : OWNER_TURN;
}

const live = new Map<string, TurnStarter>();
/** The messaging channel the running turn's answer goes back over, for a turn
 *  that came in on one: its bridge sends on the pictures the turn's tools make
 *  or look at. The session's id does not say (a linked chat has its own). */
const bridged = new Map<string, MessagingChannelId>();
/** When the owner last sent each chat a message, and its number (noteOwnerMessage);
 *  kept for the chat's life, as its outside reads are (data-lineage/external.ts). */
const ownerSpoke = new Map<string, { at: number; number: number }>();
/** When each message of the owner's arrived, in all chats: its place is its number, from 1. */
const ownerMessages: number[] = [];
/** Chats whose latest turn answered a spoken message; kept past the turn, until
 *  the next one starts, for a call that lands after a stop released it. */
const heardLatest = new Set<string>();

/** Chats whose newest message of the owner's came from the paired phone, by the
 *  channel it arrived on. A turn the app starts after it (a background task ended)
 *  is still for the person holding the phone, so the mark is kept between turns,
 *  until they write from somewhere else. */
const fromPhone = new Set<string>();

/** Record who started the turn holding `sessionId`'s slot, and the messaging
 *  channel it came in on, if one. `phone`: it came from the paired phone. Without a held slot nothing would ever
 *  forget the record, so nothing is recorded. */
export function recordTurnStarter(sessionId: string, starter: TurnStarter, bridge?: MessagingChannelId, phone = false): void {
  if (!hasActiveTurn(sessionId)) return;
  live.set(sessionId, starter);
  if (phone) fromPhone.add(sessionId); else if (starter.who !== "app") fromPhone.delete(sessionId);
  if (bridge) bridged.set(sessionId, bridge); else bridged.delete(sessionId);
  if (starter.who === "owner") ownerSpoke.set(sessionId, { at: Date.now(), number: noteOwnerMessage() });
  if (starter.who === "owner" && starter.heard) heardLatest.add(sessionId); else heardLatest.delete(sessionId);
  // After the owner's mark, so the caller's rows count as read since then.
  if (holdsCallerWrittenText(sessionId)) recordExternalIngestion(sessionId);
  onTurnRelease(sessionId, () => {
    if (live.get(sessionId) !== starter) return;
    live.delete(sessionId);
    bridged.delete(sessionId);
  });
}

/** The session's running turn read a message the owner sent it from the paired phone:
 *  they took part from there, whoever started it. */
export function notePhoneTookPart(sessionId: string): void { fromPhone.add(sessionId); }

/** Whether the session's turn came from the paired phone, or had the owner take part
 *  from it. What its ops are stamped with (Op.fromPhone). */
export function turnCameFromPhone(sessionId: string | undefined): boolean {
  return sessionId !== undefined && fromPhone.has(sessionId);
}

/** The owner sent a message just now, in any chat: its number. For one that waits for a
 *  running turn, on its arrival (chat-ws/inject-router.ts); one that starts a turn is
 *  numbered here, when the turn starts. */
export function noteOwnerMessage(): number { return ownerMessages.push(Date.now()); }

/** The number of the owner's newest message, in any chat; 0 before the first of this run. */
export function newestOwnerMessage(): number { return ownerMessages.length; }

/** When the owner's message of this number arrived; nothing for 0. */
export function ownerMessageAt(number: number): number | undefined { return ownerMessages[number - 1]; }

/** The number of the owner's message that `sessionId`'s latest turn answers: the last one it
 *  read while op `opId` ran, else the one it started from; 0 when none is on record. */
export function answeredOwnerMessage(sessionId: string | undefined, opId?: string): number {
  return typedMidTurnOf(opId).at(-1)?.number ?? ((sessionId && ownerSpoke.get(sessionId)?.number) || 0);
}

/** The messaging channel the session's running turn answers over, or null. */
export function turnBridgeOf(sessionId: string | undefined): MessagingChannelId | null {
  return (sessionId && bridged.get(sessionId)) || null;
}

/** Who started the session's running turn, or null when none is on record. */
export function turnStarterOf(sessionId: string | undefined): TurnStarter | null {
  return (sessionId && live.get(sessionId)) || null;
}

/** The pieces of `message`, which the session's running turn answers, that are
 *  the user's words to the gates, which judge the message whole beside them: of a message the app posted, only what the owner typed in
 *  it; none of one the page wrote and the owner sent with a button, or of one
 *  someone else sent; of one the page wrote around, the pieces they typed. Any
 *  other message of the owner's is taken whole, so pass it as they typed it,
 *  before a slash command in it is expanded. One with no turn on record is
 *  taken whole too: a stop can release the owner's turn, and its record, before
 *  this is asked. */
export function learnableParts(sessionId: string, message: string): readonly string[] {
  const starter = turnStarterOf(sessionId);
  if (starter?.who === "app") return starter.typedParts ?? (starter.typedText ? [starter.typedText] : []);
  if (starter?.who === "other" || starter?.composedByApp) return [];
  return starter?.typedParts ?? [message];
}

/** What memory may learn from of `message`, "" when nothing: learnableParts, less
 *  any named piece the learning pass would not have kept (learned-pieces.ts). */
export function learnableText(sessionId: string, message: string): string {
  const starter = turnStarterOf(sessionId);
  if (starter?.who === "app") return starter.typedText ?? "";
  const parts = learnableParts(sessionId, message);
  return (starter?.who === "owner" && starter.typedParts ? learnedPieces(message, parts) : parts).join("\n\n");
}

/** Whether the app wrote the message the session's running turn answers. What
 *  the owner types while such a turn runs is learned with it (canonical-run.ts). */
export function startedWithAppWords(sessionId: string): boolean {
  const starter = turnStarterOf(sessionId);
  return starter?.who === "app" || (starter?.who === "owner" && starter.composedByApp === true);
}

/** Whether the message the session's latest turn answers was heard by
 *  speech-to-text, not typed. A fact of the whole turn: text typed while a
 *  spoken turn runs is not told apart. For the memory tools, which run inside
 *  the turn; a stop releases the turn without waiting for a call it is making,
 *  so the answer stands until the next turn starts. */
export function turnWasHeard(sessionId: string | undefined): boolean {
  return sessionId !== undefined && heardLatest.has(sessionId);
}

/** A message the owner sent while a turn ran. `text` is all of it, as its row
 *  holds it; `parts` the pieces they typed, all of `text` when the page wrote
 *  nothing around them (`named` when it did). `number`: noteOwnerMessage's, from its arrival. */
export interface TypedMidTurn { text: string; parts: readonly string[]; named: boolean; number: number }

/** What the owner typed while a turn ran, by the turn's op, from the step that
 *  read it (turn-loop/inject-drain.ts) to the save (canonical-run.ts) and the gates (typedMidTurnOf). Kept by
 *  op, not session: a stopped turn's session may already be on its next turn. */
const typedMidTurn = new Map<string, TypedMidTurn[]>();
const TYPED_MID_TURN_OPS_MAX = 64;

/** Keep a message the owner typed that op `opId` has just read. `typedParts`: the
 *  pieces of it they typed, when that is not all of it. `number`: what it was given when it
 *  arrived; without one it is taken to arrive now. */
export function noteTypedMidTurn(opId: string, text: string, typedParts?: readonly string[], number = noteOwnerMessage()): void {
  if (!text.trim()) return;
  const messages = [...typedMidTurn.get(opId) ?? [], { text, parts: typedParts ?? [text], named: typedParts !== undefined, number }];
  typedMidTurn.delete(opId);
  typedMidTurn.set(opId, messages);
  // An op no live request saves (one resumed after a restart) never takes its
  // entry; the oldest such go first.
  while (typedMidTurn.size > TYPED_MID_TURN_OPS_MAX) typedMidTurn.delete(typedMidTurn.keys().next().value!);
}

/** The messages the owner has sent so far while op `opId` runs, in order. Left in
 *  place for the save that takes them (takeTypedMidTurn). */
export function typedMidTurnOf(opId: string | undefined): readonly TypedMidTurn[] {
  return (opId && typedMidTurn.get(opId)) || [];
}

/** What the owner typed while op `opId` ran, in order, as memory may learn it;
 *  forgotten once taken. */
export function takeTypedMidTurn(opId: string): string[] {
  const messages = typedMidTurn.get(opId) ?? [];
  typedMidTurn.delete(opId);
  const parts = messages.flatMap((message) => message.parts);
  return messages.some((message) => message.named) ? learnedPieces(messages.map((message) => message.text).join("\n\n"), parts) : parts;
}

/** When the owner last sent this chat a message, as epoch ms; 0 when never
 *  (in this run of the server), so everything the chat has read counts. */
export function ownerLastSpokeAt(sessionId: string | undefined): number {
  return (sessionId && ownerSpoke.get(sessionId)?.at) || 0;
}

/** Who started a turn that arrived on the chat route, by the credential the
 *  caller held: the agent calling the route itself is not the owner asking;
 *  any other caller holds the owner's credential. */
export function chatRouteStarter(role: string): TurnStarter {
  return role === "agent" ? { who: "other", by: "the agent's own request to the chat route" } : OWNER_TURN;
}

/** A sender's display name as a refusal may quote it: one line, bounded. A
 *  bridge contact chooses their own name. */
export function senderLabel(name: string): string {
  return name.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 60) || "an unnamed sender";
}
