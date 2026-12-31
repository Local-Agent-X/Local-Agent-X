// Turn input assembly. Reads op_messages + the prior turn's providerState,
// and folds in any pending redirect snapshot taken before turn_started.
// Pure read — no writes, no events; the orchestrator owns ordering.

import type { TurnInput } from "../adapter-contract.js";
import type { CanonicalMessage } from "../contract-types.js";
import type { OpMessageRow, ProviderStateEnvelope, RedirectInstruction } from "../types.js";
import type { Op } from "../../ops/types.js";
import { readLatestOpTurn, readOpMessages } from "../store.js";
import { lastTurnUsage } from "../op-usage.js";
import { getToolsForOp, getOpBaselineTokens } from "../runtime.js";
import { readOp } from "../../ops/op-store.js";
import { resolveOpModel } from "../op-model.js";
import { classifyStepEffort } from "../step-effort.js";
import { compactHistory } from "./compact-history.js";
import { whileCompacting } from "../../session/compaction-hold.js";
import { opMessageRowToChatParam } from "../chat-runner/message-convert.js";
import { setModelView } from "../../tool-execution/model-view.js";
import { getSessionBaselineTokens } from "../session-baseline.js";
import { resolveContextWindow } from "../../context-manager/model-windows.js";
import { writesAheadMidTask } from "../../context-manager/prepared-summary.js";
import { providerRunning } from "./unreachable-provider.js";
import { opAnthropicTransport } from "../../context-manager/resolve-transport.js";
import { isRuntimeFailoverBoundary } from "../../ops/target-identity.js";
import { dropStrandedToolResults } from "./orphan-tool-results.js";
import { OP_TYPE } from "../../ops/op-types.js";
import { isMidLoopRow, modelRoleOfRow, type MidLoopRowKind } from "../../harness-rows.js";
import { recallMark } from "./recalled-text.js";
import { dropWithRewrite, recallScreenshotRewrite, screenshotBatch, screenshotsLeftOut, shapeWithScreenshots, withoutScreenshots } from "./supersede-screenshots.js";
import { settledRows } from "./settled-rows.js";
import { withSearchRecords } from "./search-record-rows.js";
import { withoutRepeatedSteps } from "./repeated-steps.js";

/**
 * An op's stored rows as the conversation the model is sent, before anything
 * sized to the window (compaction, old screenshots) is applied. Also how the
 * conversation a chat's next message will replay is worked out ahead of it
 * (chat-runner/next-opening.ts).
 */
export function conversationRows(history: OpMessageRow[]): CanonicalMessage[] {
  return collapseAdjacentUserMessages(
    withSearchRecords(withoutRepeatedSteps(dropStrandedToolResults(history).map(m => ({
      messageId: m.messageId,
      role: modelRoleOfRow(m.role, m.content),
      content: m.content,
      turnIdx: m.turnIdx,
      seqInTurn: m.seqInTurn,
      createdAt: m.createdAt,
    })))),
  );
}

export async function buildTurnInput(
  op: Op,
  turnIdx: number,
  pendingRedirect: RedirectInstruction | null,
): Promise<TurnInput> {
  let messages: CanonicalMessage[] = conversationRows(readOpMessages(op.id));
  // Compact older history when near the model's context window, before any
  // adapter sees it. Ephemeral (never persisted to op_messages), recomputed each
  // turn, and a no-op under threshold. Runs on every lane — long background /
  // agent ops are exactly where the full-replay history overruns the window.
  // Sizing is anchored on the last turn's REAL provider usage when available
  // (lastTurnUsage never throws; null → pure estimate inside compactHistory).
  const model = resolveOpModel(op);
  // Old screenshots leave the view several at a time, when the model's
  // provider can take the change (supersede-screenshots.ts). They are named on the rows as stored and taken off at the end, so everything
  // between sizes the view as it is sent.
  const rows = messages;
  const prior = readLatestOpTurn(op.id);
  recallScreenshotRewrite(op.id, prior?.providerState?.viewShape);
  const batch = screenshotBatch(op);
  let screenshots = screenshotsLeftOut(rows, batch, op.id);
  let viewCompacted = false;
  let prunedThrough: string | undefined;
  let viewShape: string | undefined;
  if (model) {
    // Baseline floor: the system prompt + tool manifest (+ memory + any
    // subprocess system/MCP wrapping) the adapter sends OUTSIDE `messages` —
    // invisible to the pure token estimate. INVARIANT: this fixed overhead is
    // reserved for EVERY model; history is the only negotiable part of the
    // request. Sizing a local model against its raw window let history grow
    // until the tool manifest itself no longer fit and the adapter stripped
    // tools mid-turn (2026-09-08, 65k window, ~13k manifest) — the same
    // "prompt too long" death the Anthropic path had, one window size down.
    // The value is the session's REAL observed baseline when one exists (O(1)
    // cache, seeded from clean tool-less Anthropic turns at commit; null for
    // every other provider), else the op's string estimate registered at
    // submit — which is what every non-Anthropic model runs on. Passed
    // unconditionally: getContextStatus adds it ONLY on the pure-estimate
    // branch, so a mapped anchor (which already includes the baseline) ignores
    // it — and an UNMAPPABLE anchor still gets the floor.
    // The session value is served only when it was measured on the adapter
    // this model runs on (session-baseline.ts decides that from the
    // observation itself); a session that switched providers falls through to
    // the op estimate instead of sizing a local model by the Anthropic path's
    // ~119k wrapping.
    // Kill-switch: LAX_CONTEXT_BASELINE=0.
    // Scoped to chat_turn ops: both baseline sources describe the interactive-
    // chat tool surface only — the session cache records chat_turn commits
    // and the op estimate is registered by the chat runner — so a delegated op
    // with a narrower surface must not inherit either.
    // INVARIANT: a placeholder window gets NO fixed-overhead reservation. A
    // local model that hasn't loaded yet resolves to the 8,192 "floor" guess
    // (model-windows.ts); a ~13k baseline against it reads as 160%+ and every
    // step compacts to the aggressive minimum — summarizing the user's live
    // question away mid tool-loop — until the next op re-probes the runtime.
    // A baseline is meaningful only against a MEASURED window (the same
    // rationale as the openai-compat preflight's floor bypass: refusing on a
    // guess cannot self-correct).
    const baselineTokens = (
      process.env.LAX_CONTEXT_BASELINE !== "0"
      && op.type === OP_TYPE.chatTurn
      && resolveContextWindow(model).provenance !== "floor"
    )
      ? (getSessionBaselineTokens(op.canonical?.sessionId, model) ?? getOpBaselineTokens(op.id))
      : 0;
    // sessionBacked gates only the summary's recall-HINT line: recall confines
    // reads to the caller's session, so a session-less op would get a refusal.
    // The window is the op's billing lane's: an API key sizes at the nominal
    // window, the subscription at what that lane has been seen to serve.
    const transport = opAnthropicTransport(op);
    // Only the chat's own turn holds the chat; a worker that carries its id doesn't.
    const compacted = await whileCompacting(op.type === OP_TYPE.chatTurn ? op.canonical?.sessionId : null, () => compactHistory(
      messages, model, lastTurnUsage(op.id, transport), op.id, baselineTokens,
      Boolean(op.canonical?.sessionId), transport, screenshots, writesAheadMidTask(providerRunning(op)),
    ));
    messages = compacted.messages;
    viewCompacted = compacted.compacted;
    prunedThrough = compacted.cacheFrontierMessageId;
    if (compacted.rewritten) {
      dropWithRewrite(op.id, rows);
      screenshots = screenshotsLeftOut(rows, batch, op.id);
    }
    if (compacted.viewShape !== undefined) viewShape = shapeWithScreenshots(compacted.viewShape, screenshots.rewrittenThrough);
  }
  const shown = withoutScreenshots(messages, screenshots.leftOut);
  viewCompacted = viewCompacted || shown !== messages;
  messages = shown;
  // Tool checks that ask "does the model still hold X" read this view, not the
  // transcript (tool-execution/model-view.ts).
  setModelView(op.id, viewCompacted ? messages.map((m) => opMessageRowToChatParam({
    messageId: m.messageId,
    opId: op.id,
    turnIdx: m.turnIdx ?? turnIdx,
    seqInTurn: m.seqInTurn ?? 0,
    role: m.role,
    content: m.content,
    createdAt: m.createdAt ?? "",
  })).filter((m): m is NonNullable<typeof m> => m !== null) : null);
  const descriptor = op.runtimeDescriptor?.kind === "delegated-op"
    && op.runtimeDescriptor.adapter === "provider-exact"
    ? op.runtimeDescriptor
    : null;
  const crossedRuntimeBoundary = !!descriptor && isRuntimeFailoverBoundary(op, descriptor);
  // Tools come from the per-op registry (chat-runner registers them on
  // submit; legacy worker-pool ops don't register and get []). Without
  // this, the adapter never tells the model about its tool surface and
  // tool-needing chats degrade to "I'm in planning mode" responses.
  const input: TurnInput = {
    opId: op.id,
    turnIdx,
    messages,
    providerState: providerStateAcrossRuntimeBoundary(crossedRuntimeBoundary, prior?.providerState),
    tools: getToolsForOp(op.id),
  };
  if (pendingRedirect) input.pendingRedirect = pendingRedirect;
  // Compacted-view marker: turn-loop copies this onto the committed
  // provider_state so the NEXT turn's context sizing knows this turn's usage
  // describes the summary view, not the full replay (see types.ts).
  if (viewCompacted) input.viewCompacted = true;
  if (viewShape !== undefined) input.viewShape = viewShape;
  const settled = settledRows(messages, turnIdx, prunedThrough);
  if (settled.length > 0) input.cacheFrontierMessageIds = settled;

  // Per-step effort hint: a mechanical continuation (trailing all-ok
  // file-mechanics tool_result batch, turn > 0) lets adapters down-shift
  // reasoning effort for this step. Absent = standard = today's behavior.
  // Classifier + kill switch (LAX_STEP_EFFORT=off) live in step-effort.ts.
  if (classifyStepEffort(input) === "mechanical") input.stepEffortHint = "mechanical";

  // The situational digest is not added here: the turn loop wrote it to
  // op_messages before this read (digest-row.ts), so it arrived above as
  // history. Anything appended for one request only is missing from the next,
  // and the model's reasoning after it is then refused by the provider.
  //
  // The one volatile trailing row left is a pendingRedirect, which the
  // adapters add OUTSIDE `messages` (canonical-to-transport.ts /
  // canonical-to-chat-param.ts), folded into a trailing user row when there is
  // one. The transport places its cache breakpoint beneath it.
  if (pendingRedirect) input.ephemeralTailMessages = 1;

  return input;
}

export function providerStateAcrossRuntimeBoundary(
  crossedRuntimeBoundary: boolean,
  prior: ProviderStateEnvelope | undefined,
): ProviderStateEnvelope | undefined {
  return crossedRuntimeBoundary ? undefined : prior;
}

export function readPendingRedirect(opId: string): RedirectInstruction | null {
  const fresh = readOp(opId);
  return fresh?.canonical?.redirectInstruction ?? null;
}

// Merge adjacent same-role user messages (neither carrying images) into one
// before the model sees them. Two paths produce them: a rapid double-send
// (the user hits enter twice), and a retracted-hallucination turn whose false
// assistant text was dropped, leaving the question adjacent to the corrective
// nudge. Anthropic's Messages API tolerates these (consecutive same-role
// messages are merged into a single turn server-side), but codex-style
// transports expect strict user/assistant alternation — runs of user-only
// rows yield empty responses (see the coalesce step in providers/sanitize.ts)
// — so collapsing at the canonical view keeps every adapter's replay uniform
// instead of leaving each transport to repair it. op_messages on disk is
// untouched — this only shapes the per-turn model view. Image-bearing user
// rows are left standalone so their attachment semantics survive.
export function collapseAdjacentUserMessages(messages: CanonicalMessage[]): CanonicalMessage[] {
  const out: CanonicalMessage[] = [];
  for (const m of messages) {
    const prev = out[out.length - 1];
    if (prev && prev.role === "user" && m.role === "user" && !hasImages(prev.content) && !hasImages(m.content)) {
      // The person's message is the merged row's identity when a mid-loop row
      // leads into it: where a turn starts is read off the row's id.
      const row = isMidLoopRow(prev.content) && !isMidLoopRow(m.content) ? m : prev;
      out[out.length - 1] = { ...row, content: { text: joinUserText(prev.content, m.content), ...mergedKind(prev.content, m.content), ...recallMark(prev.content, m.content) } };
      continue;
    }
    out.push(m);
  }
  return out;
}

// Two rows the harness wrote mid-loop stay one when merged: without the mark
// the merged row reads as the user's new request, and the tool loop's
// reasoning before it is no longer sent back (adapters/row-reasoning.ts).
function mergedKind(a: unknown, b: unknown): { kind?: MidLoopRowKind } {
  if (!isMidLoopRow(a) || !isMidLoopRow(b)) return {};
  return { kind: a.kind === b.kind ? a.kind : "nudge" };
}

function hasImages(content: unknown): boolean {
  return (
    !!content &&
    typeof content === "object" &&
    Array.isArray((content as { images?: unknown }).images) &&
    (content as { images: unknown[] }).images.length > 0
  );
}

function userText(content: unknown): string {
  if (typeof content === "string") return content;
  if (content && typeof content === "object") {
    const t = (content as { text?: unknown }).text;
    if (typeof t === "string") return t;
  }
  return "";
}

function joinUserText(a: unknown, b: unknown): string {
  return [userText(a), userText(b)].filter(s => s.length > 0).join("\n\n");
}
