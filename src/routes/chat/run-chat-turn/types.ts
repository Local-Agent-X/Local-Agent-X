import type { ServerContext } from "../../../server-context.js";
import type { Role } from "../../../rbac.js";
import type { ServerEvent } from "../../../types.js";
import type { ChannelKind } from "../../../agent-request/types.js";
import type { ChatMode } from "../../../session/mode.js";
import type { TurnStarter } from "../../../session/turn-starter.js";
import type { PlaceInLine } from "../../../session/turn-order.js";

// Directive verbs that signal "the user is explicitly directing this
// attachment to a destination" — when paired with attachments, this is
// the consent signal for the threat-engine's user-consent bypass. The
// list is conservative on purpose: a vague "look at this" doesn't fire;
// "enter / submit / send / post / upload / paste / fill / add this in/to/into
// <somewhere>" does.
export const DIRECTIVE_VERB_RE = /\b(enter|submit|send|post|upload|paste|fill|add|put|record|log|register|copy)\b[^.!?]{0,80}\b(in|to|into|via|onto|inside|under|using|through)\b/i;

/**
 * Transport-agnostic sink for outbound chat events. The HTTP route handler
 * passes one that writes SSE frames to its `res`; the WS forward layer passes
 * `null` because the WS client receives events via chat-ws's own pub/sub
 * (broadcastToSession) which is wired up inside this function via
 * `ctx.chatWs.startChat(sessionId)`. Passing `null` is not a bug — it's the
 * "WS-only" mode where the SSE side-channel is intentionally absent.
 */
export type SseSink = ((event: ServerEvent) => void) | null;

export interface RunChatTurnArgs {
  sessionId: string;
  message: string;
  /** Attachments validated by ChatRequestSchema for HTTP, or passed
   *  through from the WS frame. Loose-typed because the canonical
   *  prepareAgentRequest accepts arbitrary attachment shapes. */
  attachments: Array<{ name: string; url: string; isImage: boolean }>;
  /** A string files the session under that project, null takes it out of one,
   *  undefined keeps the project the session has. */
  projectId: unknown;
  ctx: ServerContext;
  requestRole: Role;
  /** SSE side-channel sink. Pass null for WS-only delivery. */
  sseSink: SseSink;
  /** Transport metadata. Web remains the default; messaging adapters pass
   *  their real channel so preparation, routing, history sanitation, and
   *  prompt context stay on the same canonical turn path. */
  channel?: ChannelKind;
  bridgeContext?: string;
  skipMemory?: boolean;
  maxHistory?: number;
  sessionTitle?: string;
  /** The mode a NEW session is created in (session/mode.ts). Read on the
   *  session's first message only; a later frame cannot change it. */
  mode?: ChatMode;
  /** Stable provider receipt identity for idempotent pre-op effects. */
  ingressKey?: string;
  /** The sending page's id for the message: the turn answers `message_accepted`
   *  with it once the message is taken (types/server-events.ts), and the message
   *  keeps it (memory/session-message-provenance.ts). */
  clientMessageId?: string;
  /** The id of the `inject` frame whose message became this turn; the message keeps it. */
  injectId?: string;
  /** The ids of the waiting messages joined into this one (chat-ws/inject-router.ts); it keeps them. */
  joinedMessageIds?: string[];
  /** Who sent the message this turn answers (session/turn-starter.ts). Absent
   *  means the app posted it into the owner's chat: a caller carrying a
   *  message the owner sent, or another sender's, says so. */
  startedBy?: TurnStarter;
  /** false: someone other than the owner wrote the message (server/caller-turn.ts),
   *  so no word of it is read as a slash command, `/approve` included, however
   *  it is spelled or wrapped. Absent: the owner's message, read as one. */
  slashCommands?: false;
  /** The controller the turn's slot in the turn lock holds, when the caller
   *  must be able to stop this turn and no other (mcp-serve/peer-tasks.ts):
   *  aborting it stops this turn alone. Such a turn never replaces another
   *  in the slot: one already there (the owner's, started after the caller
   *  claimed the thread) refuses it as busy, and one whose controller is
   *  already aborted takes no slot. Absent: the turn makes its own, and
   *  replaces a turn there that has not committed, as the owner's next
   *  message does. */
  turnAbort?: AbortController;
  /** Called with the background worker's op id when the turn hands its
   *  message to one in place of answering it (delegation-handoff.ts), before
   *  the op is queued: for a caller (server/caller-turn.ts), the worker's op
   *  is the op its turn ran as. */
  handedOff?: (opId: string) => void;
  /** The message's place among those of its chat, when whoever took it in took
   *  one as it arrived (chat-ws/chat-handler.ts). Absent: it joins the line here. */
  place?: PlaceInLine;
}
