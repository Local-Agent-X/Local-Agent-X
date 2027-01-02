import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { ServerEvent } from "../../../types.js";
import { safeErrorMessage } from "../../../server-utils.js";
import { createLogger } from "../../../logger.js";
import { runDelegationHandoff } from "../delegation-handoff.js";
import { createRetryContext, attachRetryContext } from "../../../retry-context.js";
import type { RunChatTurnArgs } from "./types.js";
import { settleCompaction } from "../../../session/compaction-hold.js";
import { isLineBusy, joinLine, ownerWrites, TurnNotStarted, type PlaceInLine } from "../../../session/turn-order.js";
import { answeredOutsideTurn, expandSlash } from "./slash-interceptors.js";
import {
  preparePerTurnRequest, emitContextStatus,
  filterToolsForSession, applyDiscussPrefix,
} from "./prepare-and-route.js";
import { installEventWiring } from "./event-wiring.js";
import { runCanonicalChat } from "./canonical-run.js";
import { sayToChat } from "./say-to-chat.js";
import { signInRefusal } from "./sign-in-refusal.js";
import { windDownTurn } from "./turn-wind-down.js";
import { BUSY_CONVERSATION, takeTurnSlot, toAnyone, type RefusedTurn } from "./turn-slot.js";
import { endUnstartedTurn, sayRefused } from "./unstarted-turn.js";
import { sessionModeOf } from "../../../session/mode.js";
import { setSessionProject } from "../../../session/project.js";
import { sessionProjectFolder, stampSessionProjectFolder } from "../../../session/project-folder.js";
import { anchorOwnCopy } from "../../../agency/chat-own-copy.js";
import { applyFolderRule } from "../../../agency/orchestrator-role.js";
import type { Session } from "../../../types.js";
import { quietForMs } from "../../../memory/manager.js";
import { parseSentMessageIds } from "../../../broker-transport/vendor/message-ids.js";
import { sentByStarter } from "../../../session/sent-by-starter.js";
import { isSlashCommandExpansion } from "../../../slash-commands.js";
import { isListedChat } from "../../../session/remove.js";
import { nameChatAtFirstMessage, titleFromFirstMessage } from "../../../session/chat-title.js";
import { TROUBLE_TO_OTHERS } from "../../../canonical-loop/public/others-words.js";

const logger = createLogger("routes.chat.run-turn");

/**
 * Execute a single chat turn. Transport-agnostic core. Three callers:
 *
 *   - HTTP route handler (src/routes/chat.ts): passes `sseSink = (ev) => sseWrite(res, ev)`
 *     so the SSE response body matches the legacy contract for non-WS clients
 *     (browser fallback / curl).
 *
 *   - WS forward layer (src/server/lifecycle.ts wireWsChat): passes
 *     `sseSink = null` because the WS client receives events through chat-ws's
 *     own subscription (set up by `ctx.chatWs.startChat(sessionId)`).
 *     Eliminates the localhost HTTP self-loop that used to live in wireWsChat.
 *
 *   - Inbound messaging adapter (src/server/inbound-channel-runner.ts): captures
 *     canonical events for Telegram/WhatsApp replies without a shadow agent loop.
 *
 * Behavior is identical to the previous inline body: slash expansion,
 * project stamping, prepareAgentRequest, JARVIS redirect, auto-delegation,
 * canonical-loop run, turn-lock, message persistence, memory write,
 * finally-block cleanup. The only thing not owned here is HTTP-specific
 * setup (writeHead, heartbeat, res.end) — that stays at the route boundary.
 */
/** The request's durable facts onto the session it addresses. */
async function applyRequestToSession(session: Session, args: RunChatTurnArgs, message: string): Promise<void> {
  if (session.messages.length === 0) {
    // A chat the app started from another (a session offer, a collab member) was
    // named when it was made: its first message is the app's brief, not a title.
    const named = session.startedFrom && session.title ? session.title : null;
    session.title = args.sessionTitle ?? named ?? titleFromFirstMessage(message);
    // The mode is fixed here, on the session's first message (session/mode.ts).
    if (args.mode === "code") session.mode = "code";
    // Saved now, not when the reply is: every device lists the chat while its
    // first turn runs (a chat started on the phone shows on the desktop).
    if (isListedChat({ id: args.sessionId, removedAt: session.removedAt, updatedAt: session.updatedAt })) {
      void args.ctx.saveSession(session);
      // The model names it while the reply is written (session/chat-title.ts); not awaited.
      nameChatAtFirstMessage({
        session, message, save: args.ctx.saveSession,
        announce: (title) => { args.ctx.broadcastAll({ type: "chat_title", sessionId: args.sessionId, title }); },
      });
    }
  }

  // Persist the chat→project link onto the durable session so it survives
  // client-side sync and seeds future cold loads. The in-memory map (set
  // above) is the live read surface; this is its durable backing. Mirror the
  // request exactly — a chat moved out of a project clears it; a request that
  // carried no project leaves it. Once the chat has been moved on the server
  // its record is the answer (session/file-chat.ts): a message sent before the
  // move reached its page still names the old project.
  if (session.filedAt !== undefined) setSessionProject(args.sessionId, session.projectId);
  else if (args.projectId !== undefined) {
    const pid = typeof args.projectId === "string" && args.projectId ? args.projectId : undefined;
    if (session.projectId !== pid) { session.projectId = pid; void args.ctx.saveSession(session); }
  }
  // A project with an orchestrator never has two chats writing one folder: the
  // later one is moved to its own copy before this turn stamps its folder
  // (agency/orchestrator-role.ts).
  const anchor = { id: args.sessionId, mode: session.mode, projectId: session.projectId, folder: session.folder };
  try {
    const shared = sessionProjectFolder(anchor);
    const moved = shared ? await applyFolderRule(args.sessionId, shared, session.title) : null;
    if (moved) logger.info(`[orchestrator] ${moved}`);
  } catch (e) { logger.warn(`[orchestrator] folder rule failed: ${(e as Error).message}`); }
  // A session works in its project folder (session/project-folder.ts).
  stampSessionProjectFolder(anchor);
  // A chat with its own copy of the project writes there, fenced off the
  // parent repo (agency/chat-own-copy.ts).
  anchorOwnCopy(args.ctx.security, args.sessionId);
}

/**
 * The history a resume turn is sent after a prior turn was replaced. That turn
 * just salvaged its committed work into session.messages (tryAcquireOrReplace
 * awaited its completion before returning), while the prepared request
 * snapshotted history before that await, before the lock. Refreshing it lets
 * THIS resume turn see what the interrupted turn did instead of re-deriving
 * it: the same-instant "keep going" race; the common stop→read→resume path
 * was already covered by the salvage landing before the resume's prepare.
 *
 * Same shape the turn was prepared with: sanitize, then the session's
 * checkpoint, sized to the same window. Deliberately does NOT compute a new
 * checkpoint: a resume is mid-turn, and a fresh summary here would re-shape
 * the prefix the interrupted turn already sent. Null when the refresh fails;
 * the caller keeps what it had.
 */
async function historyAfterSalvage(session: Session, model: string): Promise<ChatCompletionMessageParam[] | null> {
  try {
    const { sanitizeHistory } = await import("../../../providers/sanitize.js");
    const { applyCheckpoint } = await import("../../../context-manager/checkpoint-history.js");
    const { effectiveContextWindow } = await import("../../../context-manager/effective-window.js");
    return applyCheckpoint(
      sanitizeHistory(session.messages as Parameters<typeof sanitizeHistory>[0]),
      session.compactionCheckpoint,
      effectiveContextWindow(model),
    );
  } catch (e) {
    logger.warn(`[turn-lock] cleanHistory refresh after replace failed: ${(e as Error).message}`);
    return null;
  }
}

/** Stamp the chat's current project onto the session so agent_* tool
 *  calls auto-scope. A string files the session under that project and null
 *  takes it out of one; undefined (the caller carried no project) keeps the
 *  session's project, which getOrCreateSession seeds from the durable field. */
async function stampSessionProject(sessionId: string, projectId: RunChatTurnArgs["projectId"]): Promise<void> {
  if (projectId === undefined) return;
  setSessionProject(sessionId, typeof projectId === "string" ? projectId : null);
}

/** Fresh user turn → a message while cards were pending means the user
 *  answered in words, not clicks: deny those cards (without suppression, so
 *  the model can re-raise after reading the reply). Then drop any
 *  decline-suppression from the prior turn's tool loop, so a deliberate
 *  re-request ("yes, delete it") prompts normally. Only the owner re-asks:
 *  a message someone else wrote (a peer's, an app page's, a bridge
 *  stranger's) keeps the owner's declines, so it cannot raise a declined
 *  card again. A turn with the caller's own controller (a peer's) never
 *  replaces another, so a card pending in its session is the turn's in the
 *  slot (the owner's, started after the caller claimed the thread), which
 *  refuses this one as busy: it is never this message's to answer. */
async function answerPendingCards(args: RunChatTurnArgs): Promise<void> {
  try {
    const { getApprovalManager } = await import("../../../approval-manager.js");
    if (args.turnAbort === undefined) getApprovalManager().denyPendingForSession(args.sessionId);
    if (args.slashCommands !== false && args.startedBy?.who !== "other") getApprovalManager().clearDeclines(args.sessionId);
  } catch {}
}

/** The session as the turns before left it, with this request's facts on it. */
async function openSession(args: RunChatTurnArgs, message: string): Promise<Session> {
  // Wait for any in-flight write from a prior turn to land before reading
  // session state. Without this, a fast next-turn (e.g. user types "yes"
  // while the prior turn's saveSession is still queued) can race the LRU
  // cache: if the session was evicted between turns, getOrCreateSession
  // reloads from disk and gets stale bytes — losing the assistant's last
  // turn from history. flushSession is a no-op when nothing is pending.
  await args.ctx.flushSession(args.sessionId);
  const session = args.ctx.getOrCreateSession(args.sessionId);
  await applyRequestToSession(session, args, message);
  return session;
}

/** The turn, from its place in the chat's line; callers go through
 *  run-chat-turn.ts, which runs it as its session's work (a private chat's turn
 *  sends nothing to the cloud). A turn with the caller's own controller waits in
 *  no line: it takes a free chat or is refused. */
async function runChatTurn(args: RunChatTurnArgs): Promise<void> {
  if (args.turnAbort && !args.place && isLineBusy(args.sessionId)) return sayRefused(args, toAnyone(BUSY_CONVERSATION));
  if (!args.place && args.startedBy?.who === "owner") ownerWrites(args.sessionId);
  const line = args.place ?? joinLine(args.sessionId, { stopWith: args.turnAbort?.signal });
  try {
    await runTurnInLine(args, line);
  } catch (e) {
    if (!(e instanceof TurnNotStarted)) throw e;
    await endUnstartedTurn(args, e);
  } finally {
    line.left();
  }
}

/** Its turn has come and its message is ready to be answered. Null: it was
 *  answered on the spot (a `/approve`, a room's message), wherever it stood. */
async function readyMessage(args: RunChatTurnArgs, line: PlaceInLine): Promise<{ message: string; session: Session } | null> {
  const { sessionId } = args;
  // A compact in progress owns the transcript: this turn starts once it ends,
  // so it reads (and later saves over) the compacted chat.
  await line.prepare(settleCompaction(sessionId));
  await line.prepare(stampSessionProject(sessionId, args.projectId));
  // Not given up halfway: a room's message is in the chat before this says so.
  if (await answeredOutsideTurn(args, args.message, args.channel ?? "web")) return null;
  const message = args.slashCommands === false ? args.message : await line.prepare(expandSlash(args.message, sessionId));
  await line.myTurn();
  // One may have begun while it waited.
  await line.prepare(settleCompaction(sessionId));
  await line.prepare(answerPendingCards(args));
  return { message, session: await line.prepare(openSession(args, message)) };
}

/** What the session itself says of the turn that is about to be prepared. */
const fromSession = (session: Session, sessionId: string) => ({
  quietForMs: quietForMs(session),
  compactionCheckpoint: session.compactionCheckpoint,
  mode: sessionModeOf({ id: sessionId, mode: session.mode }),
});

async function runTurnInLine(args: RunChatTurnArgs, line: PlaceInLine): Promise<void> {
  const { sessionId, attachments, ctx, requestRole, sseSink } = args;
  const channel = args.channel ?? "web";
  const ready = await readyMessage(args, line);
  if (!ready) return;
  const { session } = ready;
  let { message } = ready;
  const unexpandedMessage = message === args.message ? undefined : args.message;
  const emitSse = (event: ServerEvent) => { if (sseSink) sseSink(event); };

  let doneEmitted = false;
  let lockHeld = false;
  // What the turn lock holds for this turn, and what tells its slot from a successor's.
  const turnAbort = args.turnAbort ?? new AbortController();
  // Set the instant installEventWiring's startChat registers this turn's
  // ActiveChat — via callback, so it's accurate even when the REST of the
  // wiring throws (onEventInstalled below only flips once wiring returns).
  // Holds the entry's own AbortController: the identity token the finally's
  // terminal net passes to failChatIfCurrent, so it can only ever terminate
  // THIS turn's entry (skeptic round 2 — a wedged turn's late error path must
  // not mark a successor's live entry done). Never set for turns that exited
  // before startChat (missing credential, lock refusal), where the only live
  // entry — if any — belongs to a DIFFERENT, still-running turn.
  let chatToken: AbortController | undefined;
  let onEventInstalled = false;
  let runtimeInstalled = false;
  let retryCtxAttached = false;
  let ranOn: { provider: string; model: string } | undefined;

  const ZERO_USAGE = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  // Deliver a terminal failure to the client on whatever transport is live.
  // The WS chat UI runs with sseSink=null and only gets its per-turn onEvent
  // channel once installEventWiring runs — so a failure BEFORE that (missing
  // credential, routing, a prepare crash) has no live channel: emitSse is a
  // no-op and failChat can't terminate a chat startChat never registered. The
  // browser shows a spinner optimistically on send, so without a direct push it
  // spins forever. chatWs.emit → broadcastToSession reaches the session room
  // regardless of active-chat state, so route error+done there on the WS path.
  const emitTurnError = ({ message, othersMessage }: RefusedTurn) => {
    emitSse({ type: "error", message, othersMessage });
    emitSse({ type: "done", usage: ZERO_USAGE } as ServerEvent);
    if (!sseSink) {
      sayToChat(args, { type: "error", message, othersMessage });
      sayToChat(args, { type: "done", usage: ZERO_USAGE } as ServerEvent);
    }
    doneEmitted = true;
  };
  // Push one event on whatever transport is live — the same dual-channel rule
  // emitTurnError follows, for everything emitted BEFORE installEventWiring
  // gives WS clients their per-turn onEvent channel. chatWs.emit →
  // broadcastToSession reaches the session room regardless of active-chat
  // state; without it a WS client sees nothing at all this early in the turn.
  const emitLive = (event: ServerEvent) => {
    emitSse(event);
    if (!sseSink) sayToChat(args, event);
  };
  // One RetryContext per chat turn. Today only L1 (tool-executor's withRetry
  // for transient-network tools) reads it; the correlationId stitches its
  // log lines for this turn. See src/retry-context.ts for history.
  const retryCtx = createRetryContext();
  attachRetryContext(sessionId, retryCtx);
  retryCtxAttached = true;
  logger.info(`[retry] correlationId=${retryCtx.correlationId} sess=${sessionId.slice(0, 16)}`);
  const { releaseTurn: releaseTurnLock } = await import("../../../session/turn-lock.js");
  try {
    const prepared = await line.prepare(preparePerTurnRequest({
      sessionId, message, sessionMessages: session.messages, attachments, ctx,
      channel, bridgeContext: args.bridgeContext,
      skipMemory: args.skipMemory, maxHistory: args.maxHistory,
      ...fromSession(session, sessionId),
      isOwnersTry: args.startedBy?.who === "owner",
    }));
    // A checkpoint computed for THIS request is stored on the session so every
    // later message reuses the same summary bytes — recomputing it per message
    // is what made the request prefix churn (context-manager/checkpoint-history.ts).
    // Stored in memory here; persistTurnState writes the session at turn end.
    if (prepared.newCheckpoint) session.compactionCheckpoint = prepared.newCheckpoint;

    await line.prepare(emitContextStatus(prepared, ctx, sessionId, emitSse));

    // A chosen provider with no working sign-in ends the turn here (sign-in-refusal.ts).
    const refusal = signInRefusal(prepared, channel);
    if (refusal) return emitTurnError({ message: refusal, othersMessage: TROUBLE_TO_OTHERS });

    const providerSwitch = prepared.providerSwitch;
    // Tell the client which provider+model this turn is ACTUALLY running on.
    // Announced at each point where the turn is COMMITTED to a model turn on
    // exactly these values — never earlier. A turn the lock REFUSES runs
    // nothing, so announcing before that check describes a turn that never
    // happens. Worst case is
    // the exact bug class this event exists to kill: turn A is streaming on
    // grok, the user switches to Anthropic and sends B, the lock refuses B —
    // and B's announcement repaints the chip to Anthropic while A is still
    // streaming on grok. Deliberately NOT settings_changed: that writes
    // localStorage in every tab and would persist a transient reroute as if the
    // user had chosen it. This describes one turn's execution, never a
    // preference.
    const announceProvider = () => emitLive({
      type: "turn_provider",
      provider: prepared.provider,
      model: prepared.model,
      rerouted: !!providerSwitch,
      requestedProvider: providerSwitch?.from,
      // Derived from the discriminator, not assumed: `credential-unavailable`
      // already failed the turn above, so local-only is the only reason that
      // reaches this line today.
      reason: providerSwitch?.reason === "local-only" ? "strict local-only mode" : undefined,
    });

    const { routeMessage } = await import("../../../routing/index.js");
    message = await line.prepare(applyDiscussPrefix(message));

    const routeDecision = await line.prepare(routeMessage(prepared.provider, message, channel));
    if (routeDecision.destination === "delegate") {
      // The ack turn really does run on prepared.provider/model
      // (delegation-handoff.ts → runAgentViaCanonical with prepared's key,
      // provider and model), so this turn is committed and announces. It
      // returns before the turn lock, which is why the announcement can't
      // simply live after the lock for every path.
      announceProvider();
      const handoff = await runDelegationHandoff({
        message, sent: args.message, sessionId, prepared, ctx, session, requestRole, sseSink, ingressKey: args.ingressKey, startedBy: args.startedBy, handedOff: args.handedOff, clientMessageId: args.clientMessageId, injectId: args.injectId, joinedMessageIds: args.joinedMessageIds, line,
      });
      if (handoff.onEventInstalled) onEventInstalled = true;
      if (handoff.doneEmitted) doneEmitted = true;
      return;
    }

    const sessionTools = filterToolsForSession(prepared.tools, sessionId);

    // Acquire the turn lock BEFORE registering the chat. installEventWiring's
    // startChat does an unconditional activeChats.set(sessionId, ...); if it
    // ran first, a turn the lock is about to REFUSE would overwrite the still-
    // running turn's active-chat entry and then mark it done — the AGENTS badge
    // (broadcastActiveChats filters !done) would drop while the real turn kept
    // streaming, and Stop would hit chat.done===true and no-op, leaving the live
    // turn un-stoppable. So this controller is owned here and reaches startChat
    // only once the lock is granted. It's the one the agent loop's abortSignal
    // and the injection canary cancel, so a replace (registry.abortTurn) or a
    // canary trip actually stops the stream; user-Stop (terminateChat) aborts it
    // via the lock's abortTurn as well as the active-chat's own controller.
    const decision = await takeTurnSlot(sessionId, turnAbort, args.turnAbort !== undefined, `chat:${prepared.provider}`);
    // Refused: surface why on whatever transport is live WITHOUT calling
    // startChat, so a running turn's active-chat entry (and its
    // stoppability) is left untouched.
    if ("message" in decision) { line.stillWanted(); return emitTurnError(decision); }
    lockHeld = true;
    if (!args.maxHistory) ranOn = { provider: prepared.provider, model: prepared.model };
    line.tookSlot();
    line.stillWanted();
    // Committed: the lock is ours and the model turn below is going to run.
    announceProvider();
    if (decision.reason === "aborted-non-committing") {
      logger.info(`[turn-lock] aborted prior non-committing turn for sess=${sessionId} (was ${decision.previous?.elapsedMs}ms in, iter=${decision.previous?.iteration})`);
      prepared.cleanHistory = await line.prepare(historyAfterSalvage(session, prepared.model)) ?? prepared.cleanHistory;
    }

    // Lock is held — now it's safe to register the chat (startChat) and stream.
    // Pass turnAbort so the stream signal and the injection canary cancel the
    // same controller the lock holds.
    const wiring = await installEventWiring({
      sessionId, message, typed: args.message, clientMessageId: args.clientMessageId, joinedMessageIds: args.joinedMessageIds, injectId: args.injectId, attachments, prepared, ctx, emitSse, abortController: turnAbort, startedBy: args.startedBy, channel,
      onChatRegistered: (token) => { chatToken = token; line.running(); },
    });
    onEventInstalled = true;
    runtimeInstalled = true;

    const result = await runCanonicalChat({
      message, unexpandedMessage, sentIds: parseSentMessageIds(args), sentBy: sentByStarter(args.startedBy, args.message, isSlashCommandExpansion(message) ? undefined : message), sessionId, prepared, sessionTools, session, ctx, requestRole, channel,
      threatEngine: wiring.threatEngine,
      abortSignal: turnAbort.signal,
      primaryEventProxy: wiring.primaryEventProxy,
      wrappedOnEvent: wiring.wrappedOnEvent,
      emitSse,
      getFullResponseText: wiring.getFullResponseText,
      openStep: wiring.openStep,
    });
    if (result.doneEmitted) doneEmitted = true;
    return;
  } catch (e) {
    // Given up before it ran: its end is told by endUnstartedTurn.
    if (e instanceof TurnNotStarted) { doneEmitted = true; throw e; }
    emitTurnError({ message: safeErrorMessage(e), othersMessage: TROUBLE_TO_OTHERS });
  } finally {
    await windDownTurn({
      sessionId, session, ctx, emitSse, releaseTurnLock: () => releaseTurnLock(sessionId, turnAbort.signal),
      lockHeld, onEventInstalled, runtimeInstalled, retryCtxAttached, doneEmitted, chatToken, ranOn,
    });
  }
}

export { runChatTurn as runChatTurnBody };
