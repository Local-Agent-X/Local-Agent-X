import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { keepSessionContextReading, sessionContextReading } from "../../../canonical-loop/public/context-reading.js";
import { planUsageAfterTurn } from "../../../providers/plan-usage.js";
import type { ServerContext } from "../../../server-context.js";
import type { ServerEvent, Session } from "../../../types.js";
import type { Role } from "../../../rbac.js";
import type { ChannelKind, PreparedAgentRequest } from "../../../agent-request/types.js";
import { isMessagingChannelId } from "../../../session/channel-registry.js";
import { isSeededHistoryRow } from "../../../canonical-loop/public/message-ids.js";
import { ThreatEngine } from "../../../threat/threat-engine.js";
import { sanitizeModelOutput } from "../../../providers/output-sanitize.js";
import type { TurnError } from "../../../providers/sanitize.js";
import { keepSearches, providerSearchIn, type SearchArgs } from "../../../providers/provider-search-history.js";
import { createLogger } from "../../../logger.js";
import { markTurnPersisted } from "../../../chat-ws/state.js";
import { onceChatWritten } from "../../../memory/chat-writes.js";
import { recordMessageProvenance } from "../../../memory/session-message-provenance.js";
import type { SentMessageIds } from "../../../broker-transport/vendor/message-ids.js";
import { markSentBy, type SentBy } from "../../../sent-by.js";
import { opGaveChatBack } from "../../../ops/session-bridge.js";
import { noteTurnSaved } from "../../../ops/unsaved-turns.js";
import { markTurnFinishing, onTurnRelease } from "../../../session/turn-lock.js";
import { learnableText, startedWithAppWords, takeTypedMidTurn } from "../../../session/turn-starter.js";
import { appendTurnToSession } from "../append-turn.js";
import type { OpenStep } from "./event-wiring.js";
import { claimChatTurn, releaseChatTurn } from "./orphaned-turn.js";
import { turnFiles, type DeliveredMedia } from "../../../workspace/named-files.js";
import { TROUBLE_TO_OTHERS } from "../../../canonical-loop/public/others-words.js";

const logger = createLogger("routes.chat.canonical-run");

/** Cap on the error text carried into history — the same cap the event pump
 *  applies to the `error` ServerEvent it forwards to the UI. */
const TURN_ERROR_MESSAGE_MAX = 240;

export interface CanonicalRunInput {
  message: string;
  /** The message as it was sent, when a slash command in it was expanded into
   *  `message`: memory learns from this, not from the command's instructions.
   *  Absent: nothing was expanded. */
  unexpandedMessage?: string;
  /** The ids the message was sent under; its session row keeps them. */
  sentIds?: SentMessageIds;
  /** Who wrote it (sent-by.ts); its session row keeps that too. */
  sentBy?: SentBy;
  sessionId: string;
  prepared: PreparedAgentRequest;
  sessionTools: PreparedAgentRequest["tools"];
  session: Session;
  ctx: ServerContext;
  requestRole: Role;
  /** Where the turn came in. A messaging channel's bridge sends the turn's
   *  pictures and videos after it (server/inbound-channel-runner.ts). */
  channel: ChannelKind;
  threatEngine: ThreatEngine;
  abortSignal: AbortSignal;
  primaryEventProxy: (ev: ServerEvent) => void;
  wrappedOnEvent: (ev: ServerEvent) => void;
  /** SSE-only sink (null on WS). Retained for the orchestrator's call shape;
   *  terminal error/done now go through `wrappedOnEvent` so WS clients get them. */
  emitSse: (ev: ServerEvent) => void;
  getFullResponseText: () => string;
  openStep: OpenStep;
}

export interface CanonicalRunResult {
  /** True iff we emitted the terminal `done` event. */
  doneEmitted: boolean;
}

/** Keep the picture or video a tool sent, for the turn's file list (named-files.ts turnFiles). */
function noteDeliveredMedia(ev: ServerEvent, into: DeliveredMedia[]): void {
  if (ev.type === "tool_end" && ev.media) into.push({ tool: ev.toolName, ...ev.media });
}

export async function runCanonicalChat(input: CanonicalRunInput): Promise<CanonicalRunResult> {
  const {
    message, sentIds, sentBy, sessionId, prepared, sessionTools, session, ctx, requestRole,
    threatEngine, abortSignal, primaryEventProxy, wrappedOnEvent,
    getFullResponseText, openStep,
  } = input;

  const turnStart = Date.now();
  // Read now: a user stop can release the slot, and the record with it, before the save.
  const typedAtStart = learnableText(sessionId, input.unexpandedMessage ?? message);
  const appWords = startedWithAppWords(sessionId);
  // A turn starting cancels an auto-continue not yet sent: it answers the chat instead.
  const cutOff = await import("../../../auto-build/continue-cut-off-turn.js");
  cutOff.noteChatTurnStarted(sessionId);
  const deliveredMedia: DeliveredMedia[] = [];
  const searches: SearchArgs[] = [];
  let canonicalOpId = "";
  let salvaged = false;
  let limitStop: StopNote | null = null;

  // Fold whatever the canonical op COMMITTED (user msg + assistant tool-calls +
  // tool results) into session.messages so a turn that ends — cleanly OR by a
  // user-stop / provider error — is never erased. Runs exactly once. This is
  // what lets the user "keep going" after a stop with the prior turn's work
  // intact instead of the agent re-deriving what it just did (the 2026-06-27
  // amnesia: persistTurnState sat AFTER the stream loop, so an aborting throw
  // skipped it and the committed work never reached session.messages). Only
  // fully-committed turns are in op_messages (commitTurn writes assistant +
  // tool_results together), so the folded history is always provider-valid.
  const salvage = async (interrupted: boolean, terminalError: TurnError | null, stopNote: StopNote | null = null): Promise<void> => {
    if (salvaged) return;
    salvaged = true;
    // By this turn's own op, so another turn's words are never taken for its.
    const typedMidTurn = takeTypedMidTurn(canonicalOpId);
    const typedText = appWords ? [typedAtStart, ...typedMidTurn].filter(Boolean).join("\n\n") : typedAtStart;
    try {
      await persistTurnState({
        canonicalOpId, message, typedText, sentIds, sentBy, assistantText: getFullResponseText().trim(),
        unsavedWords: openStep.words(),
        session, ctx, sessionId,
        images: prepared.images.map((im) => ({ name: im.name, url: im.url })),
        recall: prepared.recall,
        backgroundCompletions: prepared.backgroundCompletions,
        searches,
        interrupted,
        terminalError,
        stopNote,
        abortSignal,
      });
      if (canonicalOpId) void ctx.flushSession(sessionId).then(() => onceChatWritten(sessionId, () => noteTurnSaved(canonicalOpId)));
      // Lets the chat replay know history fetched from now on holds this turn.
      markTurnPersisted(sessionId);
      // An autonomous build's chat picks itself back up after an error.
      if (terminalError && !interrupted) cutOff.continueCutOffBuildTurn(sessionId, terminalError);
      // A reply names a chat that has no name yet (session/chat-title.ts); not awaited.
      if (!interrupted && !terminalError) {
        const reply = getFullResponseText().trim();
        void import("../../../session/chat-title.js")
          .then(({ nameChatAfterReply }) => nameChatAfterReply({
            session, reply, save: ctx.saveSession,
            announce: (title) => { ctx.broadcastAll({ type: "chat_title", sessionId, title }); },
          }))
          .catch(() => {});
      }
    } catch (e) {
      logger.warn(`[chat] salvage/persist failed (${interrupted ? "interrupted" : terminalError ? "error" : "clean"}): ${(e as Error).message}`);
    } finally {
      if (canonicalOpId) releaseChatTurn(canonicalOpId);
    }
  };

  try {
    const { runChatViaCanonical } = await import("../../../canonical-loop/index.js");
    const eventStream = runChatViaCanonical({
      message,
      sentIds,
      sentBy,
      sessionId,
      prepared,
      tools: sessionTools,
      security: ctx.security,
      toolPolicy: ctx.toolPolicy,
      threatEngine,
      rbac: ctx.rbac,
      callerRole: requestRole,
      onToolEvent: (ev) => { noteDeliveredMedia(ev, deliveredMedia); primaryEventProxy(ev); },
      onStepSaved: openStep.saved,
      signal: abortSignal,
      queueMediaForBridge: isMessagingChannelId(input.channel),
    });

    let canonicalUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    let lastError: TurnError | null = null;
    for await (const ev of eventStream) {
      if (ev.type === "done") {
        if (ev.usage) canonicalUsage = ev.usage;
        continue;
      }
      if (ev.type === "chat_op_started" && typeof ev.opId === "string") {
        canonicalOpId = ev.opId;
        claimChatTurn(canonicalOpId); // saved by salvage below, not by orphaned-turn.ts
        // Once the turn gave the chat back, an op of it that never ends is not
        // what the next message waits for.
        onTurnRelease(sessionId, () => opGaveChatBack(ev.opId), abortSignal);
      }
      if (ev.type === "stopped" && (ev.firedBy === "iteration-budget" || ev.firedBy === "wall-clock")) {
        limitStop = { reason: ev.reason, firedBy: ev.firedBy, ...(ev.debug ? { debug: ev.debug } : {}) };
      }
      if (ev.type === "error") {
        // Last error wins. Whether it was TERMINAL is settled against the
        // op's final state after the drain (opEndedFailed) — not guessed here.
        lastError = turnErrorFromEvent(ev.message, ev.code);
      }
      const searched = providerSearchIn(ev);
      if (searched) searches.push(searched);
      primaryEventProxy(ev);
    }
    const canonicalElapsed = Date.now() - turnStart;
    logger.info(`[timing] canonical/chat ${prepared.model} ${canonicalElapsed}ms (sess=${sessionId.slice(0, 16)})`);

    // Emit `done` BEFORE persisting. The stream content is complete here; the
    // client finalizes off this signal (promotes its live row, saves locally,
    // clears the STREAMING indicator + stop button). Server-side persistence
    // (session save + memory chunk indexing) ran AFTER this and added 2-3s of
    // phantom streaming to the UI — worse as the session grows. Persistence is
    // server-only state and the client never waits on it, so decouple them.
    // The turn still holds the session's slot until the save below is done, so
    // it is marked finishing first: a message sent now waits for the save
    // instead of being refused as "still running" (turn-lock.ts).
    markTurnFinishing(sessionId, abortSignal);
    wrappedOnEvent({ type: "done", usage: canonicalUsage, files: turnFiles(getFullResponseText(), deliveredMedia) });

    // The stream can end gracefully even on abort (the loop just stops
    // yielding), so detect interruption here too — not only in catch.
    // An error the UI showed is narrated to the next turn's model ONLY when
    // the op actually died on it; recovered errors keep going and must not be.
    // Nor did a turn that a limit stopped: its op ends failed, on no error of its own.
    // A limit's notice is kept with the turn; a Stop the owner pressed has none to keep.
    const terminalError = lastError && !limitStop && await opEndedFailed(canonicalOpId) ? lastError : null;
    await salvage(abortSignal.aborted || limitStop !== null, terminalError, abortSignal.aborted ? null : limitStop);
    return { doneEmitted: true };
  } catch (e) {
    // Abort (user stop) or provider error mid-stream. EITHER way, salvage the
    // committed work FIRST so it lands in session.messages before the terminal
    // event — skipping this is exactly what erased the interrupted turn.
    const interrupted = abortSignal.aborted;
    logger.error(`[chat] canonical chat path ${interrupted ? "interrupted (abort)" : "threw"}: ${(e as Error).message}`);
    // A throw is terminal by construction (nothing downstream can recover it)
    // and reaches the UI as the `error` event below, so the model hears it too.
    await salvage(interrupted, interrupted ? null : turnErrorFromEvent(`exception: ${(e as Error).message}`));
    // Emit the terminal error/done via wrappedOnEvent, NOT emitSse. On WS
    // clients sseSink is null, so emitSse is a no-op and both events vanish —
    // yet we still return doneEmitted:true, which suppresses the orchestrator's
    // failChat safety net. The ActiveChat is then never marked done and the UI
    // spins until the 60s watchdog. wrappedOnEvent also drives wsChat.onEvent,
    // whose `done` handler clears the ActiveChat (mirrors the success path).
    if (!interrupted) wrappedOnEvent({ type: "error", message: `chat: ${(e as Error).message}`, othersMessage: TROUBLE_TO_OTHERS });
    wrappedOnEvent({ type: "done", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } });
    return { doneEmitted: true };
  }
}

/** The event pump folds the canonical error's code into the ServerEvent
 *  message as `<code>: <message>` (chat-runner/event-pump.ts); split it back
 *  out for the structural flag. A message without that shape (chat-runner's
 *  submit failure) keeps code "error"; one written for a person carries its
 *  code beside it. Whitespace-flattened and capped so the
 *  boundary stays one sentence. */
function turnErrorFromEvent(message: string, code?: string): TurnError {
  const m = code ? null : /^([A-Za-z0-9_.-]{1,64}): ([\s\S]*)$/.exec(message);
  const body = (m ? m[2] : message).replace(/\s+/g, " ").trim();
  return { code: code ?? (m ? m[1] : "error"), message: body.slice(0, TURN_ERROR_MESSAGE_MAX) };
}

/** Did the op itself die? The recovery modules (turn-loop/adapter-throw-
 *  recovery, reported-adapter-recovery, worker-adapter-retry) emit `error`
 *  events that reach the UI and the drain loop exactly like terminal ones —
 *  context-overflow compact-and-retry, adapter retry streaks — so the op's
 *  final state is the only signal that separates them. transitionOp persists
 *  the row BEFORE it emits state_changed, so once the stream has drained the
 *  read is current. A turn with no op (submit failed) had nothing that could
 *  recover it: terminal by construction. */
async function opEndedFailed(opId: string): Promise<boolean> {
  if (!opId) return true;
  try {
    const { readOp } = await import("../../../ops/op-store.js");
    return readOp(opId)?.canonical?.state === "failed";
  } catch (e) {
    logger.warn(`[chat] op state read failed (${opId.slice(0, 12)}) — not narrating the error: ${(e as Error).message}`);
    return false;
  }
}

/** A `stopped` event's words, as a saved row keeps them (`_stopNote`). */
type StopNote = Pick<Extract<ServerEvent, { type: "stopped" }>, "reason" | "debug" | "firedBy">;

interface PersistInput {
  canonicalOpId: string;
  message: string;
  /** What memory may learn from as the user's words: the part of the message
   *  they wrote, as they typed it (session/turn-starter.ts learnableText) and, in
   *  a turn that answers the app's words, what they typed while it ran. Absent:
   *  all of `message`. */
  typedText?: string;
  /** CanonicalRunInput.sentIds, for a message with no op row to read them from. */
  sentIds?: SentMessageIds;
  /** CanonicalRunInput.sentBy, for the same message. */
  sentBy?: SentBy;
  assistantText: string;
  /** What was shown of a step the op never saved: the turn ended in the middle of it. */
  unsavedWords?: string;
  session: Session;
  ctx: ServerContext;
  sessionId: string;
  /** This turn's images (/uploads paths) — persisted on the user message. */
  images: Array<{ name: string; url: string }>;
  /** Recall this turn showed the model; kept after the user's message. */
  recall?: PreparedAgentRequest["recall"];
  backgroundCompletions?: PreparedAgentRequest["backgroundCompletions"];
  /** The searches the provider was seen running this turn, a cut-off step's included. */
  searches?: readonly SearchArgs[];
  /** Turn ended by user-stop / abort rather than a clean done. Salvage the
   *  committed work, mark the boundary, and refresh the stale context cache. */
  interrupted?: boolean;
  /** Turn ended on a TERMINAL error the UI already showed (op state `failed`,
   *  or a throw). Same salvage + boundary treatment as `interrupted`, with an
   *  `_error` boundary row so the next turn's model explains the failure
   *  instead of re-doing the work. Recovered errors never reach here. */
  terminalError?: TurnError | null;
  /** The notice of the limit that stopped the turn (time, iterations, spend),
   *  as the live reply was sent it. Kept on the `_interrupted` row, so a chat
   *  opened again says why the turn stopped instead of reading as a Stop the
   *  owner pressed. Absent: the owner stopped it, or nothing did. */
  stopNote?: StopNote | null;
  /** This turn's abort signal — the same one its turn-lock acquire was tagged
   *  with. Used to refuse the persist if a newer turn has since taken the
   *  session's slot (write-generation check). Optional: direct callers (tests)
   *  without a lock-managed signal are always allowed. */
  abortSignal?: AbortSignal;
}

/** Persist-profile hygiene over ONE committed row's param. Assistant SPEECH
 *  only: user rows and tool rows are not model output — a tool result that
 *  legitimately contains `<think>` must persist verbatim — and each assistant
 *  row is a complete message (opMessageRowToChatParam), never a fragment of
 *  one, so per-row is the correct granularity. Clean text returns the same
 *  object, keeping the stored turn byte-identical on the fast path. */
function sanitizeAssistantRowParam(param: ChatCompletionMessageParam): ChatCompletionMessageParam {
  if (param.role !== "assistant" || typeof param.content !== "string" || !param.content) return param;
  const clean = sanitizeModelOutput(param.content, "persist");
  return clean === param.content ? param : { ...param, content: clean };
}

// Exported for the salvage regression test (an interrupted turn must persist
// its work + boundary marker instead of erasing the turn).
export async function persistTurnState(input: PersistInput): Promise<void> {
  const { canonicalOpId, message, session, ctx, sessionId, images, interrupted, terminalError, abortSignal, recall, backgroundCompletions } = input;
  // Persist-profile pass over what the MODEL said this turn (leaked template
  // tokens, reasoning tags, hallucinated tool markup, whole-reply repeats —
  // providers/output-sanitize.ts). Applied to this turn's NEW text only: the
  // streamed-accumulation fallback here and each committed assistant row
  // below. Prior-session history is never re-touched, and the _interrupted
  // boundary row pushed further down stays verbatim — this pass COMPOSES with
  // providers/sanitize.ts's control-marker handling, it doesn't replace it.
  const assistantText = sanitizeModelOutput(input.assistantText, "persist");

  // Write-generation check. A wedged turn that the turn lock force-released
  // (5s safety net) can un-wedge AFTER a replacement turn has acquired the
  // slot and written new history; its in-memory session.messages is stale and
  // the full rewrite below would erase the newer turn's rows ("agent forgot
  // what I just said"). Only the session slot's latest acquirer may persist.
  const { isCurrentTurnWriter } = await import("../../../session/turn-lock.js");
  if (!isCurrentTurnWriter(sessionId, abortSignal)) {
    logger.warn(`[chat] stale turn superseded by a newer turn — skipping persist to protect current history (sess=${sessionId.slice(0, 16)})`);
    return;
  }

  const newChatMessages: ChatCompletionMessageParam[] = [];
  // The end-of-turn profile pass scans this turn's rows for untrusted markers;
  // only a COMPLETE op-row projection yields the tool results. The projection
  // is built locally and adopted only once the loop finishes, so a throw
  // mid-loop can neither persist a truncated prefix nor pass as "recovered";
  // the fallback below cannot supply tool rows either. Both hand the pass
  // null and it declines (not provably clean).
  let turnRowsRecovered = false;
  if (canonicalOpId) {
    try {
      const { readOpMessages, opMessageRowToChatParam } = await import("../../../canonical-loop/index.js");
      const projected: ChatCompletionMessageParam[] = [];
      for (const row of readOpMessages(canonicalOpId)) {
        if (isSeededHistoryRow(row.messageId)) continue;
        const param = opMessageRowToChatParam(row);
        if (!param) continue;
        // The session row keeps the op row's own identity and time (the
        // projection to a chat message otherwise drops both).
        const adopted = sanitizeAssistantRowParam(param);
        recordMessageProvenance(adopted, { id: row.messageId, createdAt: row.createdAt, sentIds: row.sentIds });
        projected.push(adopted);
      }
      newChatMessages.push(...projected);
      turnRowsRecovered = projected.length > 0;
    } catch (e) {
      turnRowsRecovered = false;
      logger.warn(`[chat] canonical op-messages read failed: ${(e as Error).message}`);
    }
  }

  // Defensive fallback: never silently drop the user's input. The normal path
  // persists this turn's images via opMessageRowToChatParam (reads them off the
  // op row); this fallback bypasses that, so carry them explicitly here too.
  if (newChatMessages.length === 0) {
    const userMsg: ChatCompletionMessageParam & { images?: typeof images } = { role: "user", content: message };
    if (images.length > 0) userMsg.images = images;
    recordMessageProvenance(userMsg, { sentIds: input.sentIds });
    newChatMessages.push(markSentBy(userMsg, input.sentBy));
    if (assistantText) {
      newChatMessages.push({ role: "assistant", content: assistantText });
    }
  }
  const hasAssistantContent = newChatMessages.some((m) =>
    m.role === "assistant" && typeof m.content === "string" && m.content.trim().length > 0
  );
  // The words the owner was shown of a step cut short are in no row of the op.
  const lastWords = hasAssistantContent ? sanitizeModelOutput(input.unsavedWords ?? "", "persist").trim() : assistantText;
  if (lastWords) newChatMessages.push({ role: "assistant", content: lastWords });

  // A stopped or errored turn ends without the model's natural closing reply.
  // Leave the canonical boundary row (INTERRUPTED_TURN_BOUNDARY / the turn-
  // error boundary — both owned by providers/sanitize.ts, which also scrubs
  // any model echoes of them) so the resume turn reads a coherent history and
  // continues from there instead of re-deriving. Standalone assistant text is
  // a valid continuation after the salvaged messages, so this never breaks
  // the tool_use/tool_result pairing the providers require. `_interrupted` /
  // `_error` mark it structurally so UI/replay can treat it as control-plane
  // rather than speech. One row: a user stop outranks a provider error, since
  // the user's intent is the fact the next turn needs.
  await markHowItEnded(newChatMessages, interrupted, terminalError, input.stopNote ?? null);

  keepSearches(newChatMessages, input.searches ?? []);

  // The recall this turn showed the model, and the background work it was
  // told finished, stay in the chat for later turns.
  const { withRecallCarried } = await import("../../../agent-request/recall-carry.js");
  const { withCompletionsCarried } = await import("../../../agent-request/completion-carry.js");
  appendTurnToSession(session, withCompletionsCarried(withRecallCarried(newChatMessages, recall ?? null), backgroundCompletions));
  session.updatedAt = Date.now();
  keepSessionContextReading(session);
  planUsageAfterTurn(sessionContextReading(session.id)?.askedProvider);

  if (assistantText) {
    const isTrivialCanonical =
      /^(run\s+(bash|command)|execute|bash)\s*(with|:)/i.test(message.trim()) ||
      /^(ls|dir|cat|echo|Write-Output|Get-ChildItem|pwd|whoami|git\s)/i.test(message.trim());
    try {
      // Session-level external-content taint (data-lineage/external.ts): a
      // turn that ingested web/http/browser/MCP content auto-promotes only
      // facts proven free of that content, and marks them — an LLM paraphrase
      // would launder injected instructions past the content-based taint
      // gate. Computed HERE at persist time so the background end-of-turn
      // pass sees the state of the turn that spawned it.
      const { hasExternalIngestion } = await import("../../../data-lineage/external.js");
      const { latestUserMessageId } = await import("../../../tool-execution/index.js");
      await ctx.memoryManager.persistTurn({
        userMessage: message,
        typedText: input.typedText,
        ...(input.sentBy?.heard ? { heard: true as const } : {}),
        agentResponse: assistantText,
        skip: isTrivialCanonical,
        sessionId,
        userMessageId: canonicalOpId ? latestUserMessageId(canonicalOpId) : undefined,
        hasExternalTaint: hasExternalIngestion(sessionId),
        // This turn's OWN rows (user, tool calls, tool results, injects, final
        // reply) for the end-of-turn marker scan — every row, no anchor; null
        // when the op-row read failed and the tool rows are unknown.
        turnMessages: turnRowsRecovered ? newChatMessages : null,
      });
    } catch (persistErr) {
      logger.warn(`[chat] canonical persistTurn failed (proceeding): ${(persistErr as Error).message}`);
    }
  } else {
    logger.warn(`[chat] canonical turn produced no assistant text — persisting user turn only (sess=${sessionId.slice(0, 16)})`);
  }

  // What this turn was told had finished leaves its queue once the
  // conversation that now records it is on disk (ops/pending-notifications.ts).
  const saved = ctx.saveSession(session);
  if (backgroundCompletions?.length) {
    const { settleWhenSaved } = await import("../../../ops/pending-notifications.js");
    settleWhenSaved(sessionId, backgroundCompletions, saved);
  }

  // An interrupted or errored turn changed session.messages; the cached
  // memory/situational block built from the pre-interruption state is now
  // stale (its TTL would otherwise serve it to the resume turn). Evict so the
  // next turn rebuilds context that reflects the salvaged work.
  if (interrupted || terminalError) {
    try {
      const { invalidateTurnContextCache } = await import("../../../agent-request/turn-context-cache.js");
      invalidateTurnContextCache(sessionId);
    } catch { /* best-effort */ }
  }
}

/** The row that says a turn was stopped, or ended in a provider error. A stop
 *  by a limit keeps the limit's notice beside the flag: a structured field, so
 *  the row's text stays the one note the model reads. */
async function markHowItEnded(rows: ChatCompletionMessageParam[], interrupted: boolean | undefined, terminalError: PersistInput["terminalError"], stopNote: StopNote | null): Promise<void> {
  if (interrupted) {
    const { INTERRUPTED_TURN_BOUNDARY } = await import("../../../providers/sanitize.js");
    rows.push({ role: "assistant", content: INTERRUPTED_TURN_BOUNDARY, _interrupted: true, ...(stopNote ? { _stopNote: stopNote } : {}) } as ChatCompletionMessageParam);
  } else if (terminalError) {
    const { renderTurnErrorBoundary } = await import("../../../providers/sanitize.js");
    rows.push({
      role: "assistant",
      content: renderTurnErrorBoundary(terminalError),
      _error: { code: terminalError.code, message: terminalError.message },
    } as ChatCompletionMessageParam);
  }
}
