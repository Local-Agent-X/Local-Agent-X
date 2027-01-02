import type { AgentOptions } from "../../providers/types.js";
import { runAgentViaCanonical, canonicalLoopEntry } from "../../canonical-loop/index.js";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { createLogger } from "../../logger.js";
import type { ServerContext } from "../../server-context.js";
import { ThreatEngine } from "../../threat/threat-engine.js";
import type { ServerEvent } from "../../types.js";
import type { Role } from "../../rbac.js";
import type { SseSink } from "./run-chat-turn.js";
import { newOpId } from "../../ops/op-store.js";
import { buildContextPack } from "../../ops/context-pack-builder.js";
import { getRetryPolicy } from "../../ops/heartbeat.js";
import { trackOpForSession } from "../../ops/session-bridge.js";
import type { Op, OpVisibility } from "../../ops/types.js";
import type { PromptTelemetry } from "../../prompt-telemetry.js";
import { remeasurePromptTelemetry } from "../../prompt-telemetry.js";
import { toolSchemaFormatForDispatch } from "../../providers/shared/tool-shape.js";
import { renderPromptSection, type RenderedPromptSection } from "../../context/system-prompt-builder.js";
import { createHash } from "node:crypto";
import { readOp, tryWithOpLock } from "../../ops/op-store.js";
import { resolveCredential } from "../../auth/resolve.js";
import { OP_TYPE } from "../../ops/op-types.js";
import { appendTurnToSession } from "./append-turn.js";
import { recordMessageProvenance } from "../../memory/session-message-provenance.js";
import { parseSentMessageIds } from "../../broker-transport/vendor/message-ids.js";
import { markSentBy } from "../../sent-by.js";
import { sentByStarter } from "../../session/sent-by-starter.js";
import { isSlashCommandExpansion } from "../../slash-commands.js";
import { acceptanceOnce } from "./run-chat-turn/acceptance.js";
import { opStarterStamp } from "../../ops/op-starter.js";
import { linkChatWorker } from "../../autonomy/chat-profile.js";
import type { PlaceInLine } from "../../session/turn-order.js";
import { turnCameFromPhone, type TurnStarter } from "../../session/turn-starter.js";

async function submitDelegationOp(
  message: string, sessionId: string, ingressKey: string | undefined, startedBy: TurnStarter | undefined, handedOff: ((opId: string) => void) | undefined, line: PlaceInLine,
): Promise<{ opId: string }> {
  const lane = "build" as const;
  // This op registers no per-op adapter: it rides the lane default, which
  // server/canonical-loop-bootstrap.ts sets to the Anthropic adapter for every
  // lane. The credential source stamped here must be THAT credential's — not
  // the chat's `prepared.authSource`, which may belong to a different provider
  // — because cost-recording.ts books the op's ledger row under it and
  // checkpoint-stop.ts judges the spend ceiling by it.
  const laneDefaultCredential = await resolveCredential("anthropic");
  const contextPack = await buildContextPack({
    description: message,
    successCriteria: [
      "Address every concrete sub-task in the user's message",
      "Apply real edits to files when the task calls for it (don't just describe what could be done)",
      "End with a brief summary of what was changed",
    ],
    constraints: [
      "Don't ask the user clarifying questions — make the best reasonable interpretation and proceed",
      "If a step is ambiguous, document the assumption in your final summary",
    ],
    lane,
    authSource: laneDefaultCredential?.source,
    budget: { maxIterations: 30, maxWallTimeMs: 15 * 60 * 1000 },
  });
  const opId = ingressKey
    ? `op_freeform_inbound_${createHash("sha256").update(ingressKey).digest("hex").slice(0, 32)}`
    : newOpId("op_freeform");
  const op: Op = {
    id: opId,
    sessionId,
    type: OP_TYPE.freeform,
    task: message,
    contextPack,
    lane,
    retryPolicy: getRetryPolicy(OP_TYPE.freeform),
    ownerId: "local-user",
    visibility: "private" as OpVisibility,
    status: "pending",
    createdAt: new Date().toISOString(),
    attemptCount: 0,
  };
  // The worker is whoever sent the message's, as the chat turn would have been
  // (ops/op-starter.ts): someone else's message hands off someone else's work.
  const stamp = opStarterStamp(startedBy);
  if (stamp) op.startedBy = stamp;
  if (turnCameFromPhone(sessionId)) op.fromPhone = true;
  linkChatWorker(opId, sessionId); // while the turn that hands it off still runs
  // A Stop until here ends the message. From here on the worker has it, and a
  // Stop is for the reply that says so, whose stream starts in this same step.
  line.stillWanted();
  line.running();
  // Before the op can launch: a caller's turn names it as the op it ran as,
  // which the scheduler's count of the caller's day reads (mcp-serve/handed-on-admission.ts).
  handedOff?.(opId);
  if (ingressKey) {
    const admitted = tryWithOpLock(opId, () => {
      if (readOp(opId)) return true;
      canonicalLoopEntry(op, { sessionId });
      return true;
    });
    if (!admitted.acquired) throw new Error(`delegation admission lock unavailable for ${opId}`);
  } else {
    canonicalLoopEntry(op, { sessionId });
  }
  trackOpForSession(opId, sessionId, message);
  return { opId };
}

const logger = createLogger("routes.chat.delegation");

interface PreparedAgentRequest {
  apiKey: string;
  model: string;
  provider: string;
  customBaseURL?: string;
  systemPrompt: string;
  cleanHistory: unknown[];
  images?: unknown[];
  temperature?: number;
  promptTelemetry: PromptTelemetry;
  renderedPromptSections: RenderedPromptSection[];
}

interface SessionLike {
  messages: ChatCompletionMessageParam[];
  updatedAt: number;
}

interface DelegationHandoffArgs {
  message: string;
  /** The message as it was sent, before a command in it was expanded or taken off. */
  sent?: string;
  sessionId: string;
  prepared: PreparedAgentRequest;
  ctx: ServerContext;
  session: SessionLike;
  requestRole: Role;
  /** SSE side-channel sink — null for WS-only callers. WS clients still
   *  receive events via chat-ws's own pub/sub (wsChat.onEvent below). */
  sseSink: SseSink;
  ingressKey?: string;
  /** Who sent the message; absent means the app posted it. */
  startedBy?: TurnStarter;
  /** RunChatTurnArgs.handedOff. */
  handedOff?: (opId: string) => void;
  /** RunChatTurnArgs.clientMessageId: acknowledged once the worker's op is queued. */
  clientMessageId?: string;
  /** RunChatTurnArgs.injectId. */
  injectId?: string;
  /** RunChatTurnArgs.joinedMessageIds. */
  joinedMessageIds?: string[];
  /** The message's place in the chat's line. */
  line: PlaceInLine;
}

interface DelegationHandoffResult {
  /** Caller must set its `onEventInstalled` to `true` if this returns true. */
  onEventInstalled: boolean;
  /** Caller must set its `doneEmitted` to `true` if this returns true. */
  doneEmitted: boolean;
}

/**
 * Auto-delegated to worker pool: route the message into a fresh-context
 * worker subprocess and run a tiny no-tools chat turn so the agent
 * acknowledges the delegation in its own voice. Appends this message and the
 * agent's ack reply to `session.messages`, saves the session, emits the `done` SSE
 * event. Caller is expected to short-circuit (`return true`) afterwards.
 */
export async function runDelegationHandoff(args: DelegationHandoffArgs): Promise<DelegationHandoffResult> {
  const { message, sessionId, prepared, ctx, session, requestRole, sseSink, ingressKey, startedBy, handedOff } = args;

  const { linkDecisionToOpId } = await import("../../routing/index.js");

  const { opId } = await submitDelegationOp(message, sessionId, ingressKey, startedBy, handedOff, args.line);
  // A worker has the message: it is taken.
  acceptanceOnce(args.clientMessageId, [sseSink, (event) => ctx.chatWs.emit(sessionId, event)])();
  // Link the decision entry to this opId so the UI's "Stay inline"
  // button can find + override it later. Saves the full message too
  // so we can re-submit on override.
  linkDecisionToOpId(opId, message);
  // Sidebar cards are now driven by the pool's op-queued / op-dispatched
  // events (Step 6) — no manual broadcast needed here. The session
  // bridge subscribes to those and forwards bg_op_queued (with queue
  // position) and bg_op_started (when a worker picks it up) to the
  // chat WS. Cleaner than the old "fire bg_op_started immediately
  // even if the op is queued" pattern, which lied about state.
  // Instead of streaming a hardcoded "🤖 routing notice" string, run a
  // tiny no-tools chat turn so the AGENT itself acknowledges the
  // delegation in its own voice. Same chat agent the user normally
  // talks to — just told via system note that the user's message
  // was already delegated to a worker, and asked to give a
  // 1-2 sentence conversational acknowledgement.
  const delegationContext =
    `\n\n[BACKGROUND DELEGATION — STRICT ACK MODE]\n\n` +
    `The user's message above has been handed to a background worker (op id: ${opId}, ${prepared.provider}). The worker has NOT done the work yet — it is just starting. The user can SEE the worker card in the sidebar with "WORKING" status; if you contradict that, your reply looks like a lie.\n\n` +
    `HARD RULES for THIS turn — do not break any of them:\n\n` +
    `1. PRESENT PROGRESSIVE ONLY. Use "I'm starting on X", "kicking off X", "spinning up X". NEVER past tense — no "built", "created", "finished", "saved", "published", "pinned", "live", "shipped", "done". Those words are forbidden.\n` +
    `2. NO SPECIFIC OUTPUTS. Do NOT name files, paths (workspace/apps/...), URLs, sidebar entries, feature lists, or specific UI elements that "now exist". The worker has produced NOTHING yet — anything specific you name is fabricated.\n` +
    `3. NO FAKE DETAIL. Do not describe what's "included" in the not-yet-built thing ("with branding", "with FAQ", "with form fields"). Only echo back what the user asked for, in their own words, as the thing being kicked off.\n` +
    `4. ONE OR TWO SENTENCES. Conversational. Then stop.\n` +
    `5. NO TOOLS. Do not call any tool. Tools are unavailable this turn anyway.\n` +
    `6. NO JARGON. Don't say "delegation", "worker pool", "op id" — just normal "kicking it off in the background".\n\n` +
    `Good shape: "Starting on the [thing user asked for] now — I'll let you know when it's ready."\n` +
    `Bad shape: "Built it: created at workspace/apps/X/index.html and pinned." (Lies — worker hasn't built anything yet.)`;
  const delegationSystemPrompt = prepared.systemPrompt + delegationContext;
  const renderedPromptSections = [
    ...prepared.renderedPromptSections,
    renderPromptSection({
      id: "delegation-ack",
      label: "Delegation Acknowledgement",
      type: "dynamic",
      policy: "required",
      spentOn: "system_prompt",
      text: delegationContext,
    }),
  ];
  const promptTelemetry = remeasurePromptTelemetry({
    baseline: prepared.promptTelemetry,
    prompt: delegationSystemPrompt,
    tools: [],
    historyMessageCount: prepared.cleanHistory.length,
    toolSchemaFormat: toolSchemaFormatForDispatch(
      prepared.provider,
      prepared.promptTelemetry.toolSchemaFormat,
      false,
    ),
    sections: renderedPromptSections.map((section) => section.measurement),
  });

  logger.info(`[router] Auto-delegated to worker pool: op=${opId} sess=${sessionId} provider=${prepared.provider} — routing notice now agent-voiced`);

  // Continue with the normal chat flow: set up onEvent + threat engine,
  // run runAgent with the delegation context + tools=[] (force text-only).
  const wsChat = ctx.chatWs.startChat(sessionId);
  const onEvent = (event: ServerEvent) => { if (sseSink) sseSink(event); wsChat.onEvent(event); };
  ctx.setActiveOnEvent(sessionId, onEvent);
  // Orphaned-ActiveChat net (2026-07-13 audit skeptic round 2 — same class
  // as run-chat-turn/orchestrator.ts's finally net). A throw between the
  // startChat above and the terminal onEvent(done) below (runAgentViaCanonical,
  // saveSession) propagates to the orchestrator's catch, whose emitTurnError
  // is broadcast-only — it never routes through wsChat.onEvent, so this
  // entry's done flag would stay false forever: stale replay buffer, startChat
  // overwrite warnings, immortal heartbeat. On the happy path the done at the
  // end of this try DOES go through onEvent → wsChat.onEvent, marking the
  // entry done, and this catch never runs. failChatIfCurrent is identity-
  // guarded by the entry's own AbortController, so if a successor turn has
  // already overwritten the sessionId slot (wedge → forced lock release →
  // new startChat) we never mark the successor's live entry done. Empty
  // errorMessage: the orchestrator's emitTurnError owns the user-facing error.
  try {
    const threatEngineDel = new ThreatEngine(ctx.dataDir, sessionId);
    const turnStart = Date.now();
    // Canonical-loop path (P4.C5): ack turn routes through `runAgentViaCanonical`
    // so it shares the same safety stack + cancel machinery as chat. tools=[]
    // + maxIterations=1 means the iteration-loop middlewares short-circuit
    // anyway — observable behavior is identical to the legacy 1-shot path.
    // images is passed on the options envelope; agent-runner now projects them
    // into the seeded user message (matches chat-runner) so a vision-capable
    // ack model can reason about what was attached when phrasing the ack.
    const result = await runAgentViaCanonical(message, prepared.cleanHistory as ChatCompletionMessageParam[], {
      apiKey: prepared.apiKey, model: prepared.model,
      provider: prepared.provider as AgentOptions["provider"],
      baseURL: prepared.customBaseURL,
      systemPrompt: delegationSystemPrompt,
      tools: [],                                      // force text-only — no tool calls
      security: ctx.security, toolPolicy: ctx.toolPolicy,
      threatEngine: threatEngineDel, rbac: ctx.rbac, callerRole: requestRole, sessionId,
      callContext: "local",
      images: prepared.images as AgentOptions["images"],
      maxIterations: 1,                               // 1-shot — agent says its piece, ends turn
      temperature: prepared.temperature,
      signal: wsChat.abort.signal,
      onEvent,
      opType: OP_TYPE.delegationAck,
      lane: "interactive",
      promptTelemetry,
      renderedPromptSections,
    });

    // result.messages is the run's own view: [system prompt, ...the history it
    // was given (compacted), this message, ...its reply]. Only the last two
    // parts are this turn's; the rest is already in the session, in full.
    const turnRows = result.messages.slice(1 + prepared.cleanHistory.length);
    if (turnRows[0]) {
      recordMessageProvenance(turnRows[0], { sentIds: parseSentMessageIds(args) });
      markSentBy(turnRows[0], sentByStarter(startedBy, args.sent ?? message, isSlashCommandExpansion(message) ? undefined : message));
    }
    appendTurnToSession(session, turnRows);
    session.updatedAt = Date.now();
    ctx.saveSession(session as Parameters<typeof ctx.saveSession>[0]);

    const realUsage = result.usage || { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    onEvent({ type: "done", usage: realUsage });
    logger.info(`[timing] delegation-ack turn ${Date.now() - turnStart}ms (${prepared.provider}/${prepared.model}, ${realUsage.totalTokens} tokens)`);

    return { onEventInstalled: true, doneEmitted: true };
  } catch (e) {
    // The ack turn died without a done reaching wsChat.onEvent — terminate
    // OUR entry (identity-guarded) so it can't leak, then let the
    // orchestrator's catch surface the error to the client.
    try { ctx.chatWs.failChatIfCurrent(sessionId, wsChat.abort, ""); } catch {}
    throw e;
  }
}
