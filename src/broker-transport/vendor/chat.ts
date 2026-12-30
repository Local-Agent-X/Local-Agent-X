// Chat, carried on the `chat` data channel (link.ts). The desktop relays the channel to
// its own chat socket, so these are the desktop's chat frames: the phone sends
// chat/subscribe/stop/inject/approval_response and receives `event` envelopes.
//
// The desktop's event union is larger than this (its web UI renders agents, background
// ops and more). This file is the part the phone reads; the desktop checks at compile
// time that every event it emits under these types fits these shapes.

import { asNumber, asRecord, asString } from "./guards.js";
import { parseApprovalEvent } from "./approval.js";
import { parseSentMessageIds } from "./message-ids.js";
import { parseFileChange } from "./file-change.js";
import { parseCardMetadata, type ChatCard } from "./card.js";
import { parsePlanMetadata, parseSessionOfferMetadata, parseWrapUpMetadata, type PlanStep, type SessionOffer, type WrapUp } from "./progress.js";
import { parseTurnFiles, type TurnFileRef } from "./turn-files.js";
import type { FileChange } from "./file-change.js";
import type { ApprovalRequestedEvent, ApprovalResolvedEvent, ApprovalResponseFrame, ApprovalTimeoutEvent } from "./approval.js";

/** How a tool call ended (or that it is still running). */
export type ToolResultStatus = "ok" | "error" | "blocked" | "declined" | "timeout" | "running";
const TOOL_STATUSES: readonly string[] = ["ok", "error", "blocked", "declined", "timeout", "running"];

export type ToolRiskLevel = "low" | "medium" | "high";
const RISK_LEVELS: readonly string[] = ["low", "medium", "high"];

export type TurnUsage = { promptTokens: number; completionTokens: number; totalTokens: number };

// ── desktop → phone ──

/** Append `delta` to the reply. `boundary` (replay only) marks that a tool ran just
 *  before this delta, so it starts a new block of the turn's timeline. */
export type StreamDeltaEvent = { type: "stream"; delta: string; boundary?: true };
/** Replace the reply's text with `text` (also the wipe before a replay). */
export type StreamReplaceEvent = { type: "stream"; replace: true; text: string };
/** The model's thinking, on its own lane: shown collapsed, never persisted. `boundary`
 *  (replay only) marks that a tool ran just before this delta. */
export type ReasoningDeltaEvent = { type: "reasoning"; delta: string; boundary?: true };
/** Replace the thinking lane with `text` (the replay wipe sends ""). */
export type ReasoningReplaceEvent = { type: "reasoning"; replace: true; text: string };
export type ToolStartEvent = {
  type: "tool_start";
  toolName: string;
  toolCallId?: string;
  args: unknown;
  riskLevel?: ToolRiskLevel;
  context?: string;
  requiresApproval?: boolean;
  /** Epoch ms (desktop clock) the call started: a replayed call keeps its age. */
  startedAt?: number;
};
export type ToolProgressEvent = { type: "tool_progress"; toolName: string; toolCallId?: string; message: string };
export type ToolEndEvent = {
  type: "tool_end";
  toolName: string;
  toolCallId?: string;
  result: string;
  allowed: boolean;
  status?: ToolResultStatus;
  /** What a write or edit changed, read from the wire's `metadata.fileChange`. */
  fileChange?: FileChange;
  /** A card the agent showed (show_card), read from the wire's `metadata.card`. */
  card?: ChatCard;
  /** The session's step list after this call, read from `metadata.plan`. */
  plan?: PlanStep[];
  /** The turn's closing recap (wrap_up), read from `metadata.wrapUp`. */
  wrapUp?: WrapUp;
  /** A separate task offered its own chat (session_start), read from `metadata.sessionOffer`. */
  sessionOffer?: SessionOffer;
  /** The desktop's threat monitor withheld this call's result and the owner can let it
   *  through: an Approve button that sends `/approve`. Read from the wire's
   *  `metadata.clearable === "threat-consent"`. */
  approvable?: true;
};
/** The turn finished. `opId` names it, so a resubscribe can say it already holds it. */
export type DoneEvent = {
  type: "done";
  usage: TurnUsage;
  opId?: string;
  /** The workspace files the reply names, as the desktop resolved them (turn-files.ts).
   *  Absent from a desktop that predates it; a device then reads the text itself. */
  files?: TurnFileRef[];
};
/** The turn stopped early (abort, ceiling or loop guard). */
export type StoppedEvent = { type: "stopped"; reason: string; debug?: string; firedBy?: string };
export type ChatErrorEvent = { type: "error"; message: string };
/** A message sent mid-turn was queued for the running turn. `canSendNow`: a `send_now` for
 *  it has it read at once; a desktop that predates that leaves it out. The desktop says it
 *  again for every such message after each `subscribe`, and, for one a Stop held back,
 *  after the turn's end: a client lets go of what it was offered at both. */
export type InjectQueuedEvent = { type: "inject_queued"; injectId: string; canSendNow?: true };
/** The desktop's answer to a `send_now`, to every client of the chat. "interrupting": the
 *  step the agent is on is being ended (or, for a message a Stop held back, its turn is
 *  starting). "after_step": it is read once what cannot be cut short has finished, which
 *  `step` names when the desktop knows. "gone": it waits no more. None says that the
 *  message was read; only `inject_consumed` does. */
export type SendNowResultEvent = { type: "send_now_result"; injectId: string; state: "interrupting" | "after_step" | "gone"; step?: string };
/** The running turn took it in. On a replay, `message` carries its text. */
export type InjectConsumedEvent = { type: "inject_consumed"; injectId: string; message?: string };
/** The desktop's proof of life: sent every 20 s while a turn is in flight, so a client
 *  can tell a long silent step (a build, a slow tool) from a desktop that went quiet.
 *  When the desktop knows, it says what the turn is in: `phase` is a lane name
 *  ("stream", "reasoning", "tool") and `activeTool` the tool still running. */
export type OpHeartbeatEvent = { type: "op_heartbeat"; opId?: string; phase?: string; activeTool?: string };
/** A picture on a user message, as the desktop stored it (an `/uploads/<file>` path). */
export type UserMessageImage = { name: string; url: string };
/** The user's message that started this turn, as the desktop received it from any
 *  device. Every device viewing the chat gets it, the sender included, and a replay
 *  sends it again: a device that already shows the message (it sent it, or holds it in
 *  history) leaves it alone. `clientMessageId` is the id its sender gave it
 *  (message-ids.ts); absent when it was sent without one, or by an older desktop.
 *  `joinedMessageIds` are the ids of the waiting messages that were joined into this one. */
export type UserMessageEvent = { type: "user_message"; text: string; images?: UserMessageImage[]; clientMessageId?: string; joinedMessageIds?: string[] };

export type ChatServerEvent =
  | StreamDeltaEvent
  | StreamReplaceEvent
  | ReasoningDeltaEvent
  | ReasoningReplaceEvent
  | ToolStartEvent
  | ToolProgressEvent
  | ToolEndEvent
  | DoneEvent
  | StoppedEvent
  | ChatErrorEvent
  | ApprovalRequestedEvent
  | ApprovalResolvedEvent
  | ApprovalTimeoutEvent
  | InjectQueuedEvent
  | SendNowResultEvent
  | InjectConsumedEvent
  | OpHeartbeatEvent
  | UserMessageEvent;

/** The envelope every chat event arrives in. */
export type ChatEventFrame = { type: "event"; sessionId: string; event: ChatServerEvent };

// ── phone → desktop ──

/** An attachment on a user message. Images carry a base64 `dataUrl`. */
export type ChatAttachment = {
  name: string;
  size: number;
  type: string;
  isImage: boolean;
  url: string | null;
  dataUrl: string | null;
};

/** A user message. `projectId` files the session under a project and null takes it
 *  out of one; leave it out to keep the session where it is (a client with no project
 *  UI must, or every message it sends unfiles the chat). */
export type ChatSendFrame = {
  type: "chat";
  sessionId: string;
  message: string;
  attachments: ChatAttachment[];
  projectId?: string | null;
  /** The mode a NEW session is created in: a chat, or a code session (fewer prompt
   *  parts, the coding tools up front). The desktop reads it on a session's first
   *  message only and fixes it there; a client may send it on every message. Left
   *  out, the session is a chat. */
  mode?: SessionMode;
  /** The client's own id for this message (message-ids.ts), which the desktop returns
   *  on its `user_message` event and its history row. Left out by older phones. */
  clientMessageId?: string;
};

/** A session's mode, fixed when it is created. */
export type SessionMode = "chat" | "code";

/** Subscribe to a session's events. The optional fields say what the client already
 *  holds, so the desktop's replay skips a finished turn instead of sending it twice:
 *  the server time its history was read at, and the op of the last `done` it received. */
export type SubscribeFrame = { type: "subscribe"; sessionId: string; historyAsOf?: number; doneOpId?: string };

/** Abort the session's running turn. */
export type ChatStopFrame = { type: "stop"; sessionId: string };

/** A message for the turn that is running now. `injectId` (client-made) ties the
 *  inject_queued / inject_consumed events back to it. A plain `chat` frame sent
 *  mid-turn is taken in the same way, its `clientMessageId` standing in as the
 *  `injectId`; one without either has no id to follow. */
export type InjectFrame = { type: "inject"; sessionId: string; message: string; injectId: string };

/** Have a waiting message read now, by ending the step the agent is on. Only for one the
 *  desktop offered with `canSendNow`: an older desktop does not know the frame. */
export type SendNowFrame = { type: "send_now"; sessionId: string; injectId: string };

export type ChatOutboundFrame = ChatSendFrame | SubscribeFrame | ChatStopFrame | InjectFrame | SendNowFrame | ApprovalResponseFrame;

// ── parser ──

/** Is this tool result one the desktop's threat monitor withheld and the owner can let
 *  through (`metadata.clearable === "threat-consent"`)? Live events and history read it alike. */
export function isApprovableMetadata(metadata: unknown): boolean {
  return asRecord(metadata)?.clearable === "threat-consent";
}

/** A tool call ended: its result, and what the desktop attached to it (a write's file
 *  change, a card the agent showed). */
function parseToolEnd(raw: Record<string, unknown>): ToolEndEvent | null {
  const toolName = asString(raw.toolName);
  const result = asString(raw.result);
  if (toolName === null || result === null) return null;
  // An omitted `allowed` means allowed.
  const ev: ToolEndEvent = { type: "tool_end", toolName, result, allowed: raw.allowed !== false };
  const toolCallId = asString(raw.toolCallId);
  if (toolCallId !== null) ev.toolCallId = toolCallId;
  if (typeof raw.status === "string" && TOOL_STATUSES.includes(raw.status)) ev.status = raw.status as ToolResultStatus;
  const fileChange = parseFileChange(raw.metadata);
  if (fileChange !== null) ev.fileChange = fileChange;
  const card = parseCardMetadata(raw.metadata);
  if (card !== null) ev.card = card;
  const plan = parsePlanMetadata(raw.metadata);
  if (plan !== null) ev.plan = plan;
  const wrapUp = parseWrapUpMetadata(raw.metadata);
  if (wrapUp !== null) ev.wrapUp = wrapUp;
  const sessionOffer = parseSessionOfferMetadata(raw.metadata);
  if (sessionOffer !== null) ev.sessionOffer = sessionOffer;
  if (isApprovableMetadata(raw.metadata)) ev.approvable = true;
  return ev;
}

/** The most of a step's name a client is given. */
const STEP_NAME_MAX = 60;

function parseSendNowResult(raw: Record<string, unknown>): SendNowResultEvent | null {
  const injectId = asString(raw.injectId);
  const { state } = raw;
  if (injectId === null || (state !== "interrupting" && state !== "after_step" && state !== "gone")) return null;
  const step = state === "after_step" ? (asString(raw.step) ?? "").replace(/\s+/g, " ").trim().slice(0, STEP_NAME_MAX) : "";
  return step === "" ? { type: "send_now_result", injectId, state } : { type: "send_now_result", injectId, state, step };
}

function parseEvent(raw: Record<string, unknown>): ChatServerEvent | null {
  switch (raw.type) {
    case "stream": {
      if (raw.replace === true) {
        const text = asString(raw.text);
        return text === null ? null : { type: "stream", replace: true, text };
      }
      const delta = asString(raw.delta);
      if (delta === null) return null;
      return raw.boundary === true ? { type: "stream", delta, boundary: true } : { type: "stream", delta };
    }
    case "reasoning": {
      if (raw.replace === true) {
        const text = asString(raw.text);
        return text === null ? null : { type: "reasoning", replace: true, text };
      }
      const delta = asString(raw.delta);
      if (delta === null) return null;
      return raw.boundary === true ? { type: "reasoning", delta, boundary: true } : { type: "reasoning", delta };
    }
    case "approval_requested":
    case "approval_resolved":
    case "approval_timeout":
      return parseApprovalEvent(raw);
    case "inject_queued":
    case "inject_consumed": {
      const injectId = asString(raw.injectId);
      if (injectId === null) return null;
      if (raw.type === "inject_queued") return raw.canSendNow === true ? { type: "inject_queued", injectId, canSendNow: true } : { type: "inject_queued", injectId };
      const message = asString(raw.message);
      return message === null ? { type: "inject_consumed", injectId } : { type: "inject_consumed", injectId, message };
    }
    case "send_now_result":
      return parseSendNowResult(raw);
    case "tool_start": {
      const toolName = asString(raw.toolName);
      if (toolName === null) return null;
      const ev: ToolStartEvent = { type: "tool_start", toolName, args: raw.args };
      const toolCallId = asString(raw.toolCallId);
      if (toolCallId !== null) ev.toolCallId = toolCallId;
      if (typeof raw.riskLevel === "string" && RISK_LEVELS.includes(raw.riskLevel)) ev.riskLevel = raw.riskLevel as ToolRiskLevel;
      const context = asString(raw.context);
      if (context !== null) ev.context = context;
      if (typeof raw.requiresApproval === "boolean") ev.requiresApproval = raw.requiresApproval;
      const startedAt = asNumber(raw.startedAt);
      if (startedAt !== null) ev.startedAt = startedAt;
      return ev;
    }
    case "tool_progress": {
      const toolName = asString(raw.toolName);
      const message = asString(raw.message);
      if (toolName === null || message === null) return null;
      const ev: ToolProgressEvent = { type: "tool_progress", toolName, message };
      const toolCallId = asString(raw.toolCallId);
      if (toolCallId !== null) ev.toolCallId = toolCallId;
      return ev;
    }
    case "tool_end":
      return parseToolEnd(raw);
    case "done": {
      const usage = asRecord(raw.usage);
      const ev: DoneEvent = {
        type: "done",
        usage: {
          promptTokens: asNumber(usage?.promptTokens) ?? 0,
          completionTokens: asNumber(usage?.completionTokens) ?? 0,
          totalTokens: asNumber(usage?.totalTokens) ?? 0,
        },
      };
      const opId = asString(raw.opId);
      if (opId !== null) ev.opId = opId;
      const files = parseTurnFiles(raw.files);
      if (files !== null) ev.files = files;
      return ev;
    }
    case "stopped": {
      const reason = asString(raw.reason);
      if (reason === null) return null;
      const ev: StoppedEvent = { type: "stopped", reason };
      const debug = asString(raw.debug);
      if (debug !== null) ev.debug = debug;
      const firedBy = asString(raw.firedBy);
      if (firedBy !== null) ev.firedBy = firedBy;
      return ev;
    }
    case "error": {
      const message = asString(raw.message);
      return message === null ? null : { type: "error", message };
    }
    case "op_heartbeat":
      return parseHeartbeat(raw);
    case "user_message":
      return parseUserMessage(raw);
    default:
      return null;
  }
}

/** A user message keeps its text, the pictures that name a file and its sender's id; a
 *  picture without a url is dropped, and so is an id that is not one. */
function parseUserMessage(raw: Record<string, unknown>): UserMessageEvent | null {
  const text = asString(raw.text);
  if (text === null) return null;
  const images: UserMessageImage[] = [];
  for (const item of Array.isArray(raw.images) ? raw.images : []) {
    const r = asRecord(item);
    const url = r ? asString(r.url) : null;
    if (r === null || url === null || url === "") continue;
    images.push({ name: asString(r.name) ?? "", url });
  }
  const { clientMessageId, joinedMessageIds } = parseSentMessageIds(raw);
  return {
    type: "user_message",
    text,
    ...(images.length > 0 ? { images } : {}),
    ...(clientMessageId !== undefined ? { clientMessageId } : {}),
    ...(joinedMessageIds !== undefined ? { joinedMessageIds } : {}),
  };
}

/** A heartbeat keeps only the fields a client may show; anything else it carries
 *  (`iteration`, `seq`) is dropped. */
function parseHeartbeat(raw: Record<string, unknown>): OpHeartbeatEvent {
  const ev: OpHeartbeatEvent = { type: "op_heartbeat" };
  const opId = asString(raw.opId);
  if (opId !== null) ev.opId = opId;
  const phase = asString(raw.phase);
  if (phase !== null) ev.phase = phase;
  const activeTool = asString(raw.activeTool);
  if (activeTool !== null) ev.activeTool = activeTool;
  return ev;
}

/** What the desktop says about a session right after a subscribe, once its replay is
 *  sent: the ops still running in it (its chat turn and any worker it started). Empty
 *  means nothing runs there, so a turn the phone drew from what it already held, and
 *  that the replay never touched, has ended on the desktop. The desktop's frame carries
 *  more (a message count, plan mode, learning notices); the phone reads only this. */
export type SessionSnapshotFrame = { type: "session_snapshot"; sessionId: string; liveOpIds: string[] };

/** The `session_snapshot` for `sessionId`, or null for any other frame. A list entry
 *  that is not a string is dropped. */
export function parseSessionSnapshot(raw: unknown, sessionId: string): SessionSnapshotFrame | null {
  const msg = asRecord(raw);
  if (msg === null || msg.type !== "session_snapshot" || msg.sessionId !== sessionId || !Array.isArray(msg.liveOpIds)) return null;
  const liveOpIds = msg.liveOpIds.filter((id): id is string => typeof id === "string");
  return { type: "session_snapshot", sessionId, liveOpIds };
}

/** An inbound chat frame for `sessionId`, or null for any other frame type, another
 *  session, or an event this contract does not model. */
export function parseChatFrame(raw: unknown, sessionId: string): ChatEventFrame | null {
  const msg = asRecord(raw);
  if (msg === null || msg.type !== "event" || msg.sessionId !== sessionId) return null;
  const eventRaw = asRecord(msg.event);
  const event = eventRaw === null ? null : parseEvent(eventRaw);
  return event === null ? null : { type: "event", sessionId, event };
}
