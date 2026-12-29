// Chat handler registry — the single seam where the server plugs its
// turn-runner into chat-ws. wireWsChat (src/server/lifecycle.ts) registers the
// handler via manager.onChat; message-router invokes it per validated `chat`
// frame. Lives outside state.ts so the buffer/replay state stays one concern.

import type { ChannelId } from "../channel-context.js";
import type { ChatMode } from "../session/mode.js";
import { joinLine, type PlaceInLine } from "../session/turn-order.js";

/** Per-message metadata the router derives from the frame (beyond the payload). */
export interface ChatFrameMeta {
  /** Frame-claimed origin, validated by parseFrameOrigin — today only the
   *  broker bridge's "mobile" stamp. Absent = the default surface ("web"). */
  channel?: ChannelId;
  /** The frame's project: a string files the session under it, null takes it out.
   *  Absent when the frame carried none (the phone, the App IDE): the session keeps
   *  the project it has. */
  projectId?: string | null;
  /** The mode a new session is created in; ignored once it has messages. */
  mode?: ChatMode;
  /** The owner sent this message themselves, from a signed-in client. Absent
   *  for a message the app posts into a chat (session/turn-starter.ts). */
  typed?: true;
  /** The page wrote the words of this `typed` message (the owner clicked a
   *  button that sends them), so memory does not learn them as the owner's.
   *  No gate reads it: the click is still the owner acting. */
  composedByApp?: true;
  /** The pieces of this `typed` message the owner typed, in order, when the page
   *  wrote the rest of it (session/typed-parts.ts); empty, they typed nothing.
   *  Absent, they typed all of it. Beside or without `typedText`, the pieces the
   *  gates read of a message whose typed part the page wrote around. */
  typedParts?: string[];
  /** The part of a message without `typed` that is the owner's own text: all of
   *  a reply to an inbox item, and of messages joined as a turn ended, the ones
   *  they typed. What the turn may learn as their words; no gate reads it. */
  typedText?: string;
  /** The sending device's id for this message, echoed in `message_accepted` once
   *  the server takes it (types/server-events.ts) and kept with the message. */
  clientMessageId?: string;
  /** Set when an `inject` frame's message became this turn: its id, kept with
   *  the message. */
  injectId?: string;
  /** The ids of several messages sent on as this one (broker-transport/vendor/
   *  message-ids.ts), kept in place of an id of its own. This app sends each on
   *  by itself (inject-router.ts), so nothing here sets it. */
  joinedMessageIds?: string[];
}

/** Settles when the turn it started has finished (lifecycle.ts awaits the run);
 *  the socket path does not wait, a chat started from another does
 *  (session/linked-chat.ts). `place`: its place in the chat's line, when the
 *  caller took one before it came here; without it, the message joins the line now. */
export type ChatHandler = (sessionId: string, message: string, attachments: unknown[], meta?: ChatFrameMeta, place?: PlaceInLine) => void | Promise<void>;

/** What the server plugs in: it runs the message's turn from the place it was given. */
export type ChatRunner = (sessionId: string, message: string, attachments: unknown[], meta: ChatFrameMeta | undefined, place: PlaceInLine) => void | Promise<void>;

// Set by the server to process WS chat messages.
let chatHandler: ChatHandler | null = null;

/** The place is taken at the call itself: whoever calls, no message sent after
 *  this one gets ahead of it. It is given back however the turn ends. */
export function setChatHandler(run: ChatRunner): void {
  chatHandler = (sessionId, message, attachments, meta, place = joinLine(sessionId)) => {
    let turn: void | Promise<void>;
    try { turn = run(sessionId, message, attachments, meta, place); } catch (e) { place.left(); throw e; }
    return turn ? turn.finally(place.left) : place.left();
  };
}
export function getChatHandler(): ChatHandler | null { return chatHandler; }
