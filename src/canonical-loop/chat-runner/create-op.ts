import { buildContextPack } from "../../ops/context-pack-builder.js";
import { noteTurnUnsaved } from "../../ops/unsaved-turns.js";
import { getRetryPolicy } from "../../ops/heartbeat.js";
import { newOpId, writeOp } from "../../ops/op-store.js";
import { touchHolders } from "../../agency/work-claims.js";
import { trackOpForSession } from "../../ops/session-bridge.js";
import type { Op, OpVisibility } from "../../ops/types.js";
import type { CanonicalChatContext } from "../chat-runner.js";
import { seedOpMessages } from "./seed-messages.js";
import { failUnsubmittedOp } from "../unsubmitted-op.js";
import { localPromptSplit, sentSections, trailingRowText } from "./local-prompt-split.js";
import { remeasurePromptTelemetry } from "../../prompt-telemetry.js";
import { foldSystemRowsIntoPrompt } from "./message-convert.js";
import { appendSystemPromptSection } from "../../context/system-prompt-builder.js";
import { noteOpeningSummary } from "../turn-loop/compact-summary-cache.js";
import { preflightCapabilityAwarePrompt } from "../prompt-preflight.js";
import type { OpenAICompatTarget } from "../adapters/openai-compat.js";
import { recordHistoryLinks, recordUserLinks } from "../../browser/site-provenance.js";
import { OP_TYPE } from "../../ops/op-types.js";
import { opStarterStamp } from "../../ops/op-starter.js";
import { turnCameFromPhone, turnStarterOf } from "../../session/turn-starter.js";
import { noteTurnOp } from "../../session/turn-lock.js";
import { getRuntimeConfig } from "../../config.js";

const DEFAULT_REQUEST_TIME_LIMIT_MINUTES = 120;

/** The chat turn's wall clock, from the user's "Time limit per request"
 *  setting, read per turn so a change applies to the next message. 0 = no
 *  limit (worker-wall-clock.ts never arms a 0 budget). */
function readChatWallClockMs(): number {
  const minutes = getRuntimeConfig().requestTimeLimitMinutes;
  const valid = typeof minutes === "number" && Number.isFinite(minutes) && minutes >= 0;
  return (valid ? minutes : DEFAULT_REQUEST_TIME_LIMIT_MINUTES) * 60_000;
}

export interface CreatedChatOp {
  op: Op;
  wallClockMs: number;
  resolvedTarget: OpenAICompatTarget | null;
}

export async function createChatOp(ctx: CanonicalChatContext): Promise<CreatedChatOp> {
  const wallClockMs = readChatWallClockMs();
  const plannedPrompt = ctx.prepared.renderedPromptSections.map((section) => section.text).join("");
  if (plannedPrompt !== ctx.prepared.systemPrompt) {
    throw new Error("Canonical chat prompt sections do not match systemPrompt bytes");
  }
  const promptBeforeSystemHistory = ctx.prepared.systemPrompt;
  const foldedSystemPrompt = foldSystemRowsIntoPrompt(
    promptBeforeSystemHistory,
    ctx.prepared.cleanHistory,
  );
  const systemHistory = foldedSystemPrompt.slice(promptBeforeSystemHistory.length);
  appendSystemPromptSection(ctx.prepared, {
    id: "system-history",
    label: "System History",
    type: "dynamic",
    policy: "required",
    spentOn: "summary",
    text: systemHistory,
  });
  const resolvedTarget = await preflightCapabilityAwarePrompt(ctx.prepared, ctx.sessionId);
  ctx.prepared.promptTelemetry = remeasurePromptTelemetry({
    baseline: ctx.prepared.promptTelemetry,
    prompt: ctx.prepared.systemPrompt,
    tools: ctx.tools,
    historyMessageCount: ctx.prepared.cleanHistory.length,
    sections: ctx.prepared.renderedPromptSections.map((section) => section.measurement),
  });
  const contextPack = await buildContextPack({
    description: ctx.message,
    successCriteria: [],
    constraints: [],
    lane: "interactive",
    preferredProvider: ctx.prepared.provider,
    targetPin: ctx.prepared.targetPin,
    authSource: ctx.prepared.authSource,
    budget: { maxIterations: ctx.prepared.maxIterations || 30, maxWallTimeMs: wallClockMs },
  });
  // On a local wire the prompt's per-op sections are a row of the
  // conversation, not of this request (local-prompt-split.ts).
  const split = localPromptSplit(ctx.prepared, ctx.sessionId);
  if (ctx.prepared.promptTelemetry) {
    contextPack.promptTelemetry = { ...ctx.prepared.promptTelemetry, sections: sentSections(split, ctx.prepared.promptTelemetry.sections) };
  }

  const op: Op = {
    id: newOpId("op_chat_turn"),
    sessionId: ctx.sessionId,
    type: OP_TYPE.chatTurn,
    task: ctx.message,
    contextPack,
    lane: "interactive",
    retryPolicy: getRetryPolicy(OP_TYPE.chatTurn),
    ownerId: "local-user",
    visibility: "private" as OpVisibility,
    status: "pending",
    createdAt: new Date().toISOString(),
    attemptCount: 0,
    model: ctx.prepared.model,
  };
  // A turn someone other than the owner started (recorded with the turn's
  // slot, before this op) is theirs on the op too, so what it submits or
  // spawns stays theirs after the turn ends (ops/op-starter.ts).
  const startedBy = opStarterStamp(turnStarterOf(ctx.sessionId));
  if (startedBy) op.startedBy = startedBy;
  if (turnCameFromPhone(ctx.sessionId)) op.fromPhone = true;
  noteTurnOp(ctx.sessionId, ctx.signal, op.id);

  trackOpForSession(op.id, ctx.sessionId, ctx.message);
  noteOpeningSummary(op.id, systemHistory);
  // Earlier messages too: provenance lives in memory, and a restart would
  // otherwise forget a link the user pasted before it, or one a tool printed
  // (a build's download link, opened after a restart, asked the owner whether
  // its id was a password, 2026-11-26). What a tool result holds here is what
  // the model was shown, secrets already masked.
  recordHistoryLinks(ctx.sessionId, ctx.prepared.cleanHistory);
  recordUserLinks(ctx.sessionId, ctx.message);
  if (noteTurnUnsaved(op.id)) op.savedIsNoted = true;
  writeOp(op);
  // The chat is on a new turn: its claims on files are current again (ADR 0007).
  try { touchHolders(ctx.sessionId, op.id); } catch { /* coordination never fails a turn */ }
  try {
    seedOpMessages(op.id, ctx.prepared, ctx.message, split ? trailingRowText(split) : null, ctx.sentIds, ctx.sentBy);
  } catch (e) {
    failUnsubmittedOp(op.id);
    throw e;
  }
  return { op, wallClockMs, resolvedTarget };
}
