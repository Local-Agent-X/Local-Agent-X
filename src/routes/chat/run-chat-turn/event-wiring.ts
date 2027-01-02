import type { ServerContext } from "../../../server-context.js";
import type { ServerEvent } from "../../../types.js";
import type { ChannelKind, PreparedAgentRequest } from "../../../agent-request/types.js";
import { ThreatEngine } from "../../../threat/threat-engine.js";
import { heldOnceCleaned, ReplyText } from "./reply-text.js";
import { sanitizeModelOutput, stripLeakedSpecialTokensStreaming } from "../../../providers/output-sanitize.js";
import { DIRECTIVE_VERB_RE, type SseSink } from "./types.js";
import { APP_TURN, recordTurnStarter, type TurnStarter } from "../../../session/turn-starter.js";
import { isMessagingChannelId } from "../../../session/channel-registry.js";
import { messageStarted } from "../../../chat-ws/received-messages.js";
import { endsReply } from "../../../chat-ws/state.js";
import { acceptanceOnce } from "./acceptance.js";
import type { SentMessageIds } from "../../../broker-transport/vendor/message-ids.js";

export interface EventWiring {
  wsChat: ReturnType<ServerContext["chatWs"]["startChat"]>;
  threatEngine: ThreatEngine;
  /** Wrapped onEvent — runs the canary check + delivery hygiene
   *  (output-sanitize.ts) on assistant stream text, then forwards. Every
   *  other event type passes through untouched. */
  wrappedOnEvent: (event: ServerEvent) => void;
  /**
   * Wrap onEvent so `done` events from the PRIMARY provider are swallowed
   * until we know whether we need a fallback. Otherwise the UI closes
   * the stream after the first provider's 'done' and misses any fallback.
   */
  primaryEventProxy: (event: ServerEvent) => void;
  /** What the model has said this turn, as shown: without the app's own lines or the error lines. */
  getFullResponseText: () => string;
  /** The step the turn is in, which its op has not saved: the words shown of it. */
  openStep: OpenStep;
}

export interface OpenStep {
  /** The model's, not the app's. */
  words: () => string;
  /** The step was saved: the next words are another's. */
  saved: () => void;
}

export interface InstallEventWiringInput {
  sessionId: string;
  message: string;
  /** The message as the user typed it, before slash expansion: what every
   *  device viewing the chat shows as the user's row. */
  typed: string;
  /** RunChatTurnArgs.clientMessageId: acknowledged here, once the turn holds its slot,
   *  and carried on the turn's `user_message`. */
  clientMessageId?: string;
  /** RunChatTurnArgs.injectId. */
  injectId?: string;
  /** RunChatTurnArgs.joinedMessageIds: carried on the turn's `user_message`. */
  joinedMessageIds?: string[];
  attachments: Array<{ name: string; url: string; isImage: boolean }>;
  prepared: PreparedAgentRequest;
  ctx: ServerContext;
  emitSse: (ev: ServerEvent) => void;
  /**
   * The turn's abort controller — owned by the orchestrator and acquired into
   * the turn lock BEFORE this runs (so a refused turn never reaches startChat).
   * The canary trip below aborts THIS controller (the one the agent loop's
   * abortSignal is bound to), not startChat's internal one, so prompt-injection
   * detection actually cancels the live stream.
   */
  abortController: AbortController;
  /**
   * Fires synchronously the moment startChat registers this turn's ActiveChat
   * — BEFORE the rest of the wiring, which can still throw (augmentSystemPrompt
   * below). The orchestrator can't see a mid-wiring throw any other way: its
   * `onEventInstalled` flag only flips once this function RETURNS, so a throw
   * after startChat used to leave the registered entry invisible to every
   * cleanup path (2026-07-13 audit skeptic finding). `token` is the entry's
   * own AbortController (startChat's `.abort` return) — the orchestrator's
   * error path passes it to failChatIfCurrent so a wedged turn can only ever
   * terminate ITS entry, never a successor's that overwrote the sessionId
   * slot after a forced lock release (skeptic round 2).
   */
  onChatRegistered: (token: AbortController) => void;
  /** Who sent the message this turn answers; absent means the app posted it. */
  startedBy?: TurnStarter;
  /** Where the turn came in. */
  channel?: ChannelKind;
}

/** The error a turn ends on when the injection canary trips. A caller-started
 *  turn names this ending by it (server/caller-turn.ts). */
export const CANARY_TRIP_MESSAGE = "Security alert: prompt injection detected.";

/** What the client's reducer appends to the answer on an error event, and so
 *  what the delivered mirror (and a repair replace built from it) holds. */
function mirroredErrorText(message: string): string {
  return `\n\nError: ${message}`;
}

/** The user's row for this turn, as every device viewing the chat shows it. */
export function userMessageEvent(text: string, images: ReadonlyArray<{ name: string; url: string }>, sent: Pick<SentMessageIds, "clientMessageId" | "joinedMessageIds"> = {}): ServerEvent {
  return {
    type: "user_message",
    text,
    ...(images.length > 0 ? { images: images.map(({ name, url }) => ({ name, url })) } : {}),
    ...(sent.clientMessageId ? { clientMessageId: sent.clientMessageId } : {}),
    ...(sent.joinedMessageIds?.length ? { joinedMessageIds: sent.joinedMessageIds } : {}),
  };
}

export async function installEventWiring(input: InstallEventWiringInput): Promise<EventWiring> {
  const { sessionId, message, attachments, prepared, ctx, emitSse, abortController } = input;

  // The turn slot is held (see abortController above): on record before any tool call.
  // A thread a caller wrote into is marked as reading outside content there too.
  recordTurnStarter(sessionId, input.startedBy ?? APP_TURN, isMessagingChannelId(input.channel) ? input.channel : undefined, input.channel === "mobile");
  let beforeEnd = () => {}; // until there is a reply to clean
  const wsChat = ctx.chatWs.startChat(sessionId, () => beforeEnd());
  input.onChatRegistered(wsChat.abort);
  // Straight to the chat socket: an SSE or messaging caller sent the message itself.
  wsChat.onEvent(userMessageEvent(input.typed, prepared.images, input));
  messageStarted(sessionId, input);
  // The turn holds its slot: the message is taken.
  // Broadcast, not wsChat.onEvent: an answer to one send is never buffered for replay.
  acceptanceOnce(input.clientMessageId, [emitSse, (event) => ctx.chatWs.emit(sessionId, event)])();
  const onEvent = (event: ServerEvent) => { emitSse(event); wsChat.onEvent(event); };
  ctx.setActiveOnEvent(sessionId, onEvent);
  ctx.setActiveBrowserSessionId(sessionId);
  // Pin this turn's resolved provider+model so tools that spawn subprocesses
  // (build_app's CLI selection) honor the chat dropdown's active choice,
  // not whatever's stale in ~/.lax/settings.json.
  ctx.setActiveRuntime(sessionId, { provider: prepared.provider, model: prepared.model });

  const threatEngine = new ThreatEngine(ctx.dataDir, sessionId);
  // Threat-engine consent gating. Two paths can grant consent:
  //  1) Layer A — this turn's message has attachments + directive verbs
  //  2) Layer B — a prior turn granted consent via /approve, still in window
  // Either way we seed the per-turn analyzer so exfil patterns audit-but-
  // don't-block. Live failure 2026-05-13 (invoice PDF → Thrivemetrics)
  // motivates Layer A; the /approve flow handles cases Layer A misses.
  const { grantConsent, getActiveConsent } = await import("../../../threat/consent-store.js");
  if (attachments.length > 0 && DIRECTIVE_VERB_RE.test(message)) {
    grantConsent(sessionId, 30 * 60_000, `chat-attachment-with-directive (attachments=${attachments.length})`);
  }
  const activeConsent = getActiveConsent(sessionId);
  if (activeConsent) {
    threatEngine.markUserConsentFlow(activeConsent.remainingMs, activeConsent.reason);
  }
  const { augmentSystemPrompt } = await import("../system-prompt-augmentations.js");
  await augmentSystemPrompt(prepared, threatEngine, sessionId, message);

  let canaryBuffer = "";
  let rawResponseText = "";
  // Mirror of the CLIENT's visible answer text — the reducer's flat lane
  // (public/js/chat-stream-reducer.js `e.content`): forwarded deltas plus the
  // reducer's own edits (the "\n\n" break it inserts after tool events, the
  // "\n\nError: …" it appends on error events). The done intercept below runs
  // the full delivery pass over this mirror and emits a repair replace ONLY
  // when the pass changed something — so the mirror must be byte-exact, or
  // clean turns would pay a spurious replace (and the replace would clobber
  // the reducer's break/error bytes).
  const delivered = new ReplyText();
  // The same reply without the error lines, as every other viewer has it, and
  // the model's part of that, raw: the save has its own pass. And what was sent
  // since a phone's last reply ended (chat-ws/state.ts endsReply), which is all its
  // open one holds, and the same with its paragraph breaks. All of them are marked
  // at each saved step.
  const said = new ReplyText();
  const model = new ReplyText();
  let sinceError = new ReplyText();
  let sinceErrorDrawn = new ReplyText();
  const markShown = () => { for (const reply of [delivered, said, sinceError, sinceErrorDrawn]) reply.mark(); };
  /** The whole reply, for those who replace theirs with it: what each of them holds. */
  const replaceWith = (event: Extract<ServerEvent, { type: "stream"; replace: true }>) => {
    const text = said.value, shown = delivered.value, open = sinceError.value;
    onEvent([text, shown, open].every((t) => t === event.text) ? event
      : { ...event, text, ...(shown === text ? {} : { shown }), ...(open === text ? {} : { sinceError: open }) });
  };
  // The client renders the ACCUMULATED deltas — there is no final full-text
  // event (`done` carries only usage; the reducer just flips status) — so the
  // full delivery pass runs where a reply closes: just before each event a phone
  // ends its reply at, since it takes no replace for it after, and before the
  // owner's Stop, which ends the chat at once. When it changes
  // what streamed, ONE repair replace goes out first; clean turns hit the
  // identity fast path and cost nothing extra.
  const repairShown = () => {
    if (!sinceError.value) return; // nothing said since the last pass
    const drawn = sinceErrorDrawn.value;
    if (![delivered, said, sinceErrorDrawn].map((reply) => reply.repair()).some(Boolean)) return;
    sinceError.set(heldOnceCleaned(sinceError.value, drawn, sinceErrorDrawn.value));
    markShown();
    replaceWith({ type: "stream", replace: true, text: said.value, repair: true });
  };
  beforeEnd = repairShown;

  const wrappedOnEvent = (event: ServerEvent) => {
    if (event.type === "stream" && "delta" in event && event.delta) {
      canaryBuffer += event.delta; rawResponseText += event.delta;
      if (canaryBuffer.length > 200) canaryBuffer = canaryBuffer.slice(-200);
      const canaryTrip = threatEngine.checkOutput(canaryBuffer) || (rawResponseText.length % 500 < 10 ? threatEngine.checkOutput(rawResponseText) : null);
      if (canaryTrip) { emitSse({ type: "error", message: CANARY_TRIP_MESSAGE, othersMessage: CANARY_TRIP_MESSAGE }); abortController.abort(); return; }
      // Live answer deltas get ONLY the stateless special-token strip — the
      // full pass needs whole-document context (code spans, tag pairing) a
      // delta lacks. Whatever this misses (split tokens, reasoning tags,
      // hallucinated tool markup) the done intercept repairs on final text.
      // Reasoning-lane events are a different type and pass through below.
      const stripped = stripLeakedSpecialTokensStreaming(event.delta);
      if (!event.fromApp) model.append(event.delta);
      // Junk-only delta: drop it. The pump never emits empty deltas, and
      // forwarding "" would let the reducer's tool-boundary rule insert a
      // paragraph break for text that doesn't exist.
      if (stripped.length === 0) return;
      // The page draws the stop's notice and not its line (types/server-events.ts). What
      // came before is cleaned first, so no replace has to carry the line to it as text.
      if (event.stopLine) repairShown();
      else delivered.append(stripped);
      said.append(stripped);
      sinceError.append(stripped);
      sinceErrorDrawn.append(stripped);
      // The app's line between two steps stays when the next one is taken back.
      if (event.fromApp && !model.sinceMark) markShown();
      onEvent(stripped === event.delta ? event : { ...event, delta: stripped });
      return;
    }
    if (event.type === "stream" && "replace" in event && event.replace === true) {
      // The loop rewrites the step it is in, or takes it back to try it again: it
      // knows no other. Clients replace the whole reply, so they are sent all of
      // it. Rare and final-shaped, so the full delivery pass is both affordable
      // and safe here.
      const clean = sanitizeModelOutput(event.text, "delivery");
      delivered.takeBack(clean, false);
      said.takeBack(clean, true);
      model.takeBack(clean, true);
      sinceError.takeBack(clean, false);
      sinceErrorDrawn.takeBack(clean, false);
      replaceWith(event);
      return;
    }
    if (event.type === "tool_start" || event.type === "tool_end") {
      for (const reply of [delivered, said, model, sinceErrorDrawn]) reply.toolBoundary();
    } else if (endsReply(event)) {
      repairShown();
      if (event.type === "error" && event.message) delivered.errorLine(mirroredErrorText(event.message));
      for (const reply of [said, model]) reply.toolBoundary(); // what it says next is a paragraph of its own
      sinceError = new ReplyText();
      sinceErrorDrawn = new ReplyText();
    }
    onEvent(event);
  };

  const primaryEventProxy = (event: ServerEvent) => {
    if (event.type === "done") return; // defer — we'll emit after fallback decision
    wrappedOnEvent(event);
  };

  return {
    wsChat,
    threatEngine,
    wrappedOnEvent,
    primaryEventProxy,
    getFullResponseText: () => model.value,
    openStep: { words: () => model.sinceMark, saved: () => { model.mark(); markShown(); } },
  };
}
