// Branches on msg.type from the WS client. Each handler is small enough
// to keep inline; splitting per-handler would scatter the routing
// without making any single branch easier to follow.
//
// ONE exception, taken deliberately: `inject` lives in ./inject-router.ts.
// It outgrew "small enough" — a three-signal liveness decision plus a
// deferred promote-on-release pass that outlives the frame that armed it —
// and its own explanation was the longest thing in this file.
//
// Subscribe / unsubscribe mutate the per-connection subscription set;
// stop / reconnect_op / etc. operate on session-level state.

import { noteClientReport, noteSubscribed } from "./connection-log.js";
import type { WebSocket } from "ws";
import { createLogger } from "../logger.js";
import { getApprovalManager } from "../approval-manager.js";
import { getChatHandler, type ChatFrameMeta } from "./chat-handler.js";
import { messageIdsOf, parseSentMessageIds } from "../broker-transport/vendor/message-ids.js";
import { parseChatMode } from "../session/mode.js";
import { messageText } from "../session/stored-offer.js";
import { typedPartsOf } from "../session/typed-parts.js";
import { readRecentSessionMessages } from "../ops/session-bridge.js";
import { getLearningNoticesForSession, getMessageCountForSession } from "./state.js";
import { broadcastToSession, terminateChat } from "./broadcast.js";
import { sendFrame } from "./frames.js";
import { answerRepeated, forgetMessage, receiveMessage, replayWaitingMessages, waitingMessageIds } from "./received-messages.js";
import { replayBufferedEvents } from "./replay.js";
import { handleReconnectOp } from "./reconnect-op.js";
import { handleIdeRuntimeError } from "./ide-runtime-error.js";
// Static import, like everything the inject path touches: that path is
// synchronous by contract (see inject-router.ts's import note).
import { handleInject } from "./inject-router.js";
import { handleSendNow } from "./send-now.js";
import { replaySendNowOffers } from "./send-now-offer.js";
import type { RawAttachment } from "../agent-request/attachments.js";
import { hasActiveTurn, isStopping } from "../session/turn-lock.js";
import { isLineBusy, joinLine, ownerWrites, type PlaceInLine } from "../session/turn-order.js";
import { parseFrameOrigin } from "../channel-context.js";
import { setEnforcedPlanMode, isEnforcedPlanMode } from "../canonical-loop/public/plan-ledger.js";
import { clearSoftPlanMode } from "../tools/plan-tools.js";
import { handleAgentRedirect, handleAgentControl } from "./agent-controls.js";
import { sendWorkersSnapshot } from "./workers-snapshot.js";
import { handleInboxFrame } from "./inbox-frames.js";
import { handlePushFrame } from "../phone-push/index.js";
import { resolveDurableApproval } from "./approval-durable-resolve.js";
import type { ScreenAttachment } from "../screen-stream/index.js";
import { handleProcessRelayAck } from "./process-relay-router.js";
import { isDriveTurn, noteMessageSurface } from "../drive-mode/turn-surface.js";
import { quickCommand } from "../drive-mode/quick-commands.js";
import { reconcilePendingProcessRelaysInBackground } from "../canonical-loop/public/process-relay.js";

const logger = createLogger("chat-ws");

export interface RouterContext {
  ws: WebSocket;
  subscriptions: Set<string>;
  /** Live-screen signaling session for device sockets (null for operator). */
  screen?: ScreenAttachment | null;
}

/** Frames about the socket itself, not a chat: the page's ping and its
 *  report of what it saw before reconnecting. True when it was one. */
function handleConnectionFrame(ws: WebSocket, msg: Record<string, unknown>): boolean {
  // JSON ping/pong — browser WS API doesn't expose protocol-level
  // ping frames, so the client sends {type:"ping"} and we echo
  // {type:"pong"} so it can detect half-open from its end too.
  if (msg.type === "ping") {
    try { sendFrame(ws, { type: "pong", ts: Date.now() }); } catch {}
    return true;
  }
  if (msg.type === "client_diag") {
    noteClientReport(ws, msg);
    return true;
  }
  return false;
}

export function attachMessageRouter(ctx: RouterContext): void {
  const { ws, subscriptions } = ctx;
  ws.on("message", async (data: Buffer) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    // CT-7: JSON.parse accepts non-object literals (`null`, `42`, `"x"`) and
    // arrays. A bare `null` frame parses fine, then `msg.type` throws
    // TypeError → unhandledRejection (survived only by the global crash
    // guard, one CRASH line per frame). Require a plain object to dispatch.
    if (msg === null || typeof msg !== "object" || Array.isArray(msg)) return;

    // WebRTC live-screen signaling (rtc_*) — consumed by the per-device session
    // before the chat branches; returns true when it claimed the frame.
    if (ctx.screen && ctx.screen.handleMessage(msg)) return;

    const type = msg.type as string;
    const sessionId = msg.sessionId as string;

    if (handleConnectionFrame(ws, msg)) return;
    if (handleProcessRelayAck(msg, subscriptions)) return;

    if (type === "subscribe" && sessionId) {
      noteSubscribed(ws, sessionId);
      setImmediate(() => { void reconcilePendingProcessRelaysInBackground(sessionId); });
      // CT-3: coalesce buffered stream deltas into one `replace` on replay so
      // a mid-turn reconnect doesn't append the whole partial onto the partial
      // the client already holds (duplicated bubble + corrupted persisted
      // history once promoteLiveToMessages runs).
      replayBufferedEvents(ws, sessionId, {
        ...(typeof msg.historyAsOf === "number" ? { historyAsOf: msg.historyAsOf } : {}),
        ...(typeof msg.doneOpId === "string" ? { doneOpId: msg.doneOpId } : {}),
      });
      // After the replay, which has every word so far: what was held until now
      // goes to those who followed the chat already.
      subscriptions.add(sessionId);
      // Session snapshot — late subscribers (page reload, leave-and-come-back,
      // WS reconnect after server restart) get the current truth so the
      // renderer can reconcile stale UI:
      //   - worker chips stuck on "working" because the terminal event went
      //     out while no one was listening
      //   - chat messages that landed on disk but never reached this client
      // The per-session `events` replay above only fires for sessions still
      // in `activeChats` (live op); once `activeChats.delete` runs at op
      // completion the buffer is gone. This snapshot is what closes that
      // gap — works whether the session is live or fully completed.
      try {
        const { listOpsForSession } = await import("../ops/session-bridge.js");
        // A message whose turn has not started is told of first, and listed by its
        // id: it runs next, so the chat is not at rest (received-messages.ts).
        replayWaitingMessages(ws, sessionId);
        const liveOpIds = [...listOpsForSession(sessionId), ...waitingMessageIds(sessionId)];
        const countFn = getMessageCountForSession();
        const messageCount = countFn ? countFn(sessionId) : 0;
        const noticesFn = getLearningNoticesForSession();
        sendFrame(ws, {
          type: "session_snapshot",
          sessionId,
          liveOpIds,
          messageCount,
          planMode: isEnforcedPlanMode(sessionId),
          learningNotices: noticesFn ? noticesFn(sessionId) : [],
        });
        replaySendNowOffers(ws, sessionId);
      } catch (e) {
        logger.warn(`[ws-chat] session_snapshot failed for ${sessionId}: ${(e as Error).message}`);
      }
      return;
    }

    if (type === "unsubscribe" && sessionId) {
      subscriptions.delete(sessionId);
      return;
    }

    if (type === "reconnect_op" && sessionId && typeof msg.opId === "string") {
      await handleReconnectOp(ws, sessionId, msg.opId, typeof msg.sinceSeq === "number" ? msg.sinceSeq : -1);
      return;
    }

    if (type === "stop" && sessionId) {
      handleStop(sessionId);
      return;
    }

    // Enforced plan mode toggle — a user-only control. enabled:false IS the
    // approval event: it lifts the standing mutation ban (and any model-set
    // soft plan mode) in one step. Pre-dispatch reads the flag dynamically,
    // so a mid-op approval unblocks the very next tool call.
    if (type === "plan_mode" && sessionId && typeof msg.enabled === "boolean") {
      const changed = setEnforcedPlanMode(sessionId, msg.enabled);
      if (!msg.enabled) clearSoftPlanMode(sessionId);
      if (changed) logger.info(`[ws-chat] enforced plan mode ${msg.enabled ? "ON" : "OFF (user approval)"} sess=${sessionId}`);
      broadcastToSession(sessionId, { type: "plan_mode_changed", enforced: msg.enabled });
      return;
    }

    if (type === "inject" && sessionId) {
      handleInjectFrame(ws, sessionId, msg);
      return;
    }

    if (type === "send_now" && sessionId) {
      handleSendNow(sessionId, msg.injectId);
      return;
    }

    if (type === "chat" && sessionId) {
      noteMessageSurface(sessionId, msg.surface);
      await handleChat(ctx, sessionId, msg);
      return;
    }

    if (type === "ide_runtime_error" && sessionId) {
      await handleIdeRuntimeError(sessionId, msg);
      return;
    }

    if (type === "agent-redirect" && msg.agentId && msg.instruction) {
      await handleAgentRedirect(ws, String(msg.agentId), String(msg.instruction));
      return;
    }

    if (type === "approval_response" && msg.approvalId) {
      await handleApprovalResponse(ws, msg);
      return;
    }

    if (type === "agent-control" && msg.agentId && msg.action) {
      await handleAgentControl(ws, String(msg.agentId), String(msg.action));
      return;
    }

    if (type === "workers_list") {
      await sendWorkersSnapshot(ws);
      return;
    }

    // The phone's inbox: inbox_list / inbox_read / inbox_act.
    if (await handleInboxFrame(ws, msg)) return;
    // The phone's alerts: push_register / push_unregister.
    if (handlePushFrame(ws, msg)) return;
  });
}

function handleStop(sessionId: string): void {
  // terminateChat aborts the in-flight provider stream and marks the turn
  // stopped in the turn lock: the next message waits for it to end and be
  // saved, five seconds at most when a subprocess stalls, and is not refused.
  terminateChat(sessionId, { abort: true, errorMessage: "Stopped by user" });
}

/** The words of a `chat` or `inject` frame. A tap on a recap's answer names the
 *  recap's call and the option (`answer`), since the label drawn may be masked. */
function sentText(sessionId: string, msg: Record<string, unknown>): string {
  return messageText(() => readRecentSessionMessages(sessionId), msg.answer, typeof msg.message === "string" ? msg.message : "");
}

/** Whether the page says it wrote this frame's words itself (public/js/chat-send.js).
 *  An older page doesn't say, and its message is taken as typed. */
function composedByApp(msg: Record<string, unknown>): true | undefined {
  return msg.composedByApp === true || undefined;
}

/** A mid-turn message may be a photo with no words; it carries its files as a
 *  `chat` frame does. */
function handleInjectFrame(ws: WebSocket, sessionId: string, msg: Record<string, unknown>): void {
  const attachments = Array.isArray(msg.attachments) ? (msg.attachments as RawAttachment[]) : [];
  const text = sentText(sessionId, msg).trim();
  if (!text && attachments.length === 0) return;
  const sent = parseSentMessageIds({ injectId: msg.injectId });
  if (!receiveMessage(sessionId, sent, ws)) return answerRepeated(ws, sessionId, sent);
  noteMessageSurface(sessionId, msg.surface);
  const injectId = typeof msg.injectId === "string" && msg.injectId ? msg.injectId : undefined;
  handleInject(sessionId, text, injectId, attachments, undefined, composedByApp(msg), typeof msg.asked === "string" ? msg.asked : undefined, typedPartsOf(msg.typedParts, text, sessionId));
}

async function handleChat(ctx: RouterContext, sessionId: string, msg: Record<string, unknown>): Promise<void> {
  // Accept the message if there's text OR at least one attachment.
  // Image-only sends (paste-and-send with no typed caption) have
  // msg.message === "" and would silently drop without this guard.
  const _atts = (msg.attachments || []) as unknown[];
  const _msgText = sentText(sessionId, msg);
  const handler = getChatHandler();
  // [chat-diag] grep-able trace for the fresh-install chat-doesnt-work
  // bug. Routes through console.log so it lands in ~/.lax/logs/server.log
  // (logger.* writes direct to process.stdout, bypassing the file
  // override in index.ts).
  console.log(`[chat-diag] ws-chat recv sess=${sessionId.slice(-8)} len=${_msgText.length} atts=${_atts.length} handler=${handler ? "set" : "null"}`);
  if (!_msgText && _atts.length === 0) {
    logger.warn(`[ws-chat] dropping empty chat from sess=${sessionId} (no text and no attachments)`);
    return;
  }
  const _imgCount = _atts.filter(a => (a as { isImage?: unknown })?.isImage).length;
  logger.info(`[ws-chat] recv sess=${sessionId} msg_len=${_msgText.length} atts=${_atts.length} imgs=${_imgCount} handler=${handler ? "set" : "null"}`);
  // A `chat` re-send that arrives WHILE a turn holds this session must be
  // ABSORBED into that turn, not routed to startChat. The turn lock's
  // tryAcquireOrReplace would otherwise either abort+replace the live turn or
  // refuse with "previous request still running, cancel it first" — so a user
  // who re-sends because the app looks hung gets a duplicated bubble or a
  // restarted answer. The inject lane already does the right thing: queue it
  // and let the running turn drain it inline (or, once nothing is live, promote
  // it). Route through that SAME machinery rather than forking a parallel
  // absorb path; an inject carries its attachments, so a message with a photo
  // is absorbed the same way. Synchronous, ahead of the awaits below, for the
  // same reason inject-router.ts is (its enqueue must not yield mid-frame).
  // The page's message id rides on the inject as its id, so the inject_* ack
  // that answers it is the acceptance the page waits for.
  const sent = parseSentMessageIds(msg);
  const { clientMessageId } = sent;
  if (!receiveMessage(sessionId, sent, ctx.ws)) {
    ctx.subscriptions.add(sessionId);
    return answerRepeated(ctx.ws, sessionId, sent);
  }
  const typedParts = typedPartsOf(msg.typedParts, _msgText, sessionId);
  // The bridge stamps a phone's frames with origin:"mobile". Validated:
  // arbitrary origin claims from other clients are dropped, not trusted.
  const origin = parseFrameOrigin(msg.origin) ?? undefined;
  // A message whose turn is still being prepared (or held by a compact) takes in
  // those behind it the same way. A turn of its own beside it would cut it off,
  // and one ahead of messages still waiting would be answered before them.
  ownerWrites(sessionId);
  const id = (typeof msg.injectId === "string" && msg.injectId ? msg.injectId : undefined) ?? clientMessageId;
  if (takesInMessages(sessionId) || (isLineBusy(sessionId) && !isCommand(sessionId, _msgText))) {
    ctx.subscriptions.add(sessionId); // so this socket receives the inject_* acks
    handleInject(sessionId, _msgText, id, _atts as RawAttachment[], clientMessageId, composedByApp(msg), undefined, typedParts, origin);
    return;
  }
  // Its place is taken here: the steps below wait, and the next frame must not
  // get ahead of it. A command keeps the place it has among what waits.
  const place = joinLine(sessionId, {
    staysBehindStop: true,
    ...(id !== undefined ? { id, onMoveAfterWait: () => broadcastToSession(sessionId, { type: "inject_consumed", injectId: id }) } : {}),
  });
  try {
    await startChatTurn({ ctx, place, sessionId, msg, text: _msgText, attachments: _atts, meta: { ...(origin ? { channel: origin } : {}), ...(clientMessageId ? { clientMessageId } : {}), typed: true, ...(composedByApp(msg) ? { composedByApp: true } : {}), ...(typedParts ? { typedParts } : {}) } });
  } catch (e) {
    place.left();
    throw e;
  }
}

/** Whether a turn holds the chat and reads what is sent while it runs. A
 *  stopped one does not: the next message is a turn of its own, after it. */
const takesInMessages = (sessionId: string): boolean => hasActiveTurn(sessionId) && !isStopping(sessionId);

/** Words the chat handler acts on itself, which a turn would only read: a slash
 *  command, and Handler mode's one-word commands. */
function isCommand(sessionId: string, text: string): boolean {
  return text.startsWith("/") || (isDriveTurn(sessionId) && quickCommand(text) !== null);
}

/** Hand the message to the chat handler, with what the frame says of its chat. */
async function startChatTurn({ ctx, place, sessionId, msg, text, attachments, meta }: { ctx: RouterContext; place: PlaceInLine; sessionId: string; msg: Record<string, unknown>; text: string; attachments: unknown[]; meta: ChatFrameMeta }): Promise<void> {
  // Stamp the chat's current project onto the session so agent_* tool
  // calls auto-scope. The web client sends projectId on every chat message
  // (null when the chat is in no project). A client with no project UI
  // leaves it out, and then the session keeps the project it has: treating
  // the absence as null unfiled the chat on every phone message.
  const projectMeta = "projectId" in msg ? { projectId: typeof msg.projectId === "string" ? msg.projectId : null } : {};
  if ("projectId" in projectMeta) {
    try {
      const { setSessionProject } = await import("../session/project.js");
      setSessionProject(sessionId, projectMeta.projectId);
    } catch (e) {
      logger.warn(`[ws-chat] failed to set session project: ${(e as Error).message}`);
    }
  }
  // Stamp the IDE app's dir as the session work root, the same way and for the
  // same reason as projectId above: the App IDE frame carries appId, and
  // without it every tool default (relative paths, bash cwd, glob's search
  // base) anchored to the workspace — an IDE turn for one app globbed the
  // whole repo and edited the platform's own CSS (2026-07-15). Cleared for
  // frames with no appId, so a non-IDE chat never inherits an anchor.
  try {
    const { stampIdeWorkRoot } = await import("../session/ide-work-root.js");
    const anchored = stampIdeWorkRoot(sessionId, msg.appId);
    if (anchored) logger.info(`[ws-chat] sess=${sessionId} anchored to ${anchored}`);
  } catch (e) {
    logger.warn(`[ws-chat] failed to set IDE work root: ${(e as Error).message}`);
  }
  ctx.subscriptions.add(sessionId);
  // A new session's mode (session/mode.ts); the turn reads it only when the
  // session has no messages yet.
  const mode = parseChatMode(msg.mode);
  const handler = getChatHandler();
  if (!handler) { place.left(); return forgetMessage(sessionId, messageIdsOf(meta)); }
  handler(sessionId, text, attachments, { ...meta, ...projectMeta, ...(mode ? { mode } : {}) }, place);
}

async function handleApprovalResponse(ws: WebSocket, msg: Record<string, unknown>): Promise<void> {
  const approvalId = String(msg.approvalId);
  // Only a JSON true is a yes. Any other value, the text "false" included, is
  // an unclear answer, and an unclear answer denies.
  const approved = msg.approved === true;
  const rememberForSession = msg.rememberForSession === true;
  try {
    // Happy path: the card is live in-process — the waiting tool call's
    // promise settles and the manager's settle hook does the durable
    // bookkeeping. No reply needed (unchanged behavior).
    if (getApprovalManager().resolveApproval(approvalId, approved, rememberForSession)) return;
  } catch (e) {
    sendFrame(ws, { type: "error", message: `Approval response failed: ${e}` });
    return;
  }
  // Unknown in-process (restart / rediscovered durable card) — fall through
  // to the durable-record resolve. `opId` is optional on the frame; durable
  // cards from /api/approvals/pending carry it.
  await resolveDurableApproval(ws, approvalId, approved, rememberForSession, msg.opId);
}

