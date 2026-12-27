// Audit phase: threat-engine post-evaluation, result budgeting, PostToolUse
// hook, tool_end event, structured chip harvest, image-vs-text msg shaping.
// Always runs (preBlocked + unknown-tool paths included), since threat +
// hooks need visibility into block messages too.

import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { USER_HINTS, isBlockLayer, type ToolResult, type ToolChip } from "../types.js";
import { failureLead, renderToolResultForModel, statusOf, withMetadata, withNote } from "../tools/result-helpers.js";
import { screenUntrustedText } from "../sanitize.js";
import { getActivePluginToolMetadata } from "../plugin-system/tool-metadata.js";
import { getHookEngine } from "../hooks/hook-engine.js";
import { logToolUsage, type ToolFailureFields } from "./tool-usage-telemetry.js";
import { knownFailureNote } from "./known-failure-note.js";
import { failureRecordOf } from "./failure-record.js";
import { recordManualReportFailure } from "../manual-reports.js";
import { actionOf } from "../tools/failure-signature.js";
import { appendProvenance, type ProvenanceSource } from "../data-lineage/provenance.js";
import { createTargetPath } from "./create-target-path.js";
import { capWithSpill } from "../tools/result-spill.js";
import { budgetReadResult } from "./read-budget.js";
import type { Phase, ToolCallContext } from "./context.js";
import { CONTINUE } from "./context.js";
import { mediaRefOf, toolMessage } from "./tool-message-carry.js";
import { buildDenyReason, restrictedCall } from "../tool-policy/packs/threat-engine-pack.js";
import { resolveContextWindow } from "../context-manager/model-windows.js";
import { toolManifestTokens } from "../context-manager/request-fit.js";
import { DEFAULT_MAX_RESULT_CHARS, READ_MAX_RESULT_CHARS, SHELL_MAX_RESULT_CHARS, toolResultCapChars } from "../context-manager/tool-result-cap.js";
import { outputOf, shellCommandOf, waitsForShellCommand } from "../tool-registry.js";
import { isExternalIngestingTool } from "../data-lineage/external.js";
import { lastBrowserPageUrl } from "../browser/site-provenance.js";
import { recordOutsideFile, recordOutsideSpill } from "./outside-files.js";
import { recordShown } from "../tools/shell-sightings.js";
import { resolveOutputReserve } from "../context-manager/output-reserve.js";
import { readOp } from "../ops/op-store.js";
import { resolveOpModel } from "../canonical-loop/public/op-facts.js";
import { STAGE_RECOVERY } from "./stage-recovery.js";
import { isTrustedSend } from "../tools/http-egress-guard.js";
import { screenToolResult } from "./injection-exposure.js";
import { rememberAgentContacts } from "./first-contact-gate.js";

type ToolResultWithImage = ToolResult & {
  _image?: { path: string; question: string; mime: string; b64: string };
  _images?: Array<{ path: string; question: string; mime: string; b64: string }>;
};

// Two semantically different blocks flow through here. An exfil/sink block is a
// CONSENT problem — a human must vouch for the data flow, so the message routes
// the model to /approve. A loop block is a PROGRESS problem — the model is
// repeating itself with no consent to grant, so /approve is a dead end; it needs
// to stop and change approach. Keeping these welded (one /approve template for
// both) is what dead-ended a benign read-only grep↔read loop in the field.
export function threatBlockMessage(reason: string | undefined, loop: boolean): string {
  if (loop) {
    return (
      `STOPPED: you're repeating the same tool calls without making progress (${reason}). ` +
      `This is a loop, not a permissions problem — asking the user to approve anything will NOT ` +
      `unblock it. Stop and use what the previous results already told you, then change approach: ` +
      `a different tool, a broader or different search, or a concrete edit. If you genuinely cannot ` +
      `make progress, say so plainly and report what you found and what's left.`
    );
  }
  // This check runs after the call: whatever the call did has happened, and
  // only its result is held back. The owner answers with the Approve & retry
  // button on the chat's notice (desktop and phone), which grants 30 minutes of
  // consent and sends the agent back to retry; typing `/approve` still works.
  // Without a way out named here the model narrated "Tool call: ..." and
  // stopped (2026-05-13); told only "/approve", it asked the owner to type it
  // after they had already approved (2026-12-09).
  return (
    `WITHHELD by the threat monitor: ${reason}\n\n` +
    `The call already ran; only its result is withheld. The user has an Approve & retry button under this message. ` +
    `Tell them in one line what you were doing and that the button lets it through. ` +
    `Do not retry before they approve: you will hit the same block.`
  );
}

// The POST-execution (flip-turn) restriction deny fires only on the FLIP turn —
// when evaluating THIS tool's result is what pushed the session into restricted
// mode, so the pre-dispatch pack couldn't have caught it. It renders the SAME
// truthful, evidence-naming message as the pre-dispatch path by calling the one
// canonical builder, buildDenyReason (threat-engine-pack.ts). The old line
// ("Session threat level elevated") carried USER_HINTS.network and sent a live
// session into a connectivity-debugging flail (2026-07-23).

function evaluateThreat(ctx: ToolCallContext): void {
  const { threatEngine, tc, args } = ctx;
  if (!threatEngine) return;
  const result = ctx.result!;
  // The outbound guard already judged this send before it ran; the two
  // reasons it passes one that are the user's call carry over, so the
  // engine does not re-judge them as exfiltration.
  const threat = threatEngine.evaluateToolResult(tc.name, args, result.content, ctx.allowed, {
    trustedDestination: isTrustedSend(tc.name, args),
    approvedByUser: ctx.approvedByUser === true,
    approvedInCommand: ctx.approvedInCommand === true,
  });
  if (threat.blocked) {
    ctx.result = {
      content: threatBlockMessage(threat.reason, !!threat.loop),
      isError: true,
      status: "blocked",
      metadata: {
        layer: "threat",
        userHint: threat.loop ? USER_HINTS.retryExhausted : USER_HINTS.threatConsent,
        ...(threat.loop ? {} : { clearable: "threat-consent" as const }),
        recovery: threat.loop
          ? "The same call kept failing. Stop repeating it: try a different approach, or tell the user what is stuck."
          : STAGE_RECOVERY.threat,
      },
    };
  }
  // The turn the session turned restricted: withhold this call's result by the
  // same rule the pre-dispatch pack refuses the next call with.
  if (threatEngine.isRestricted() && restrictedCall(tc.name, args)) {
    const evidence = threatEngine.getRestrictionEvidence();
    ctx.result = {
      content: `BLOCKED: ${buildDenyReason(evidence)}`,
      isError: true,
      status: "blocked",
      metadata: {
        layer: "threat", userHint: USER_HINTS.threatRestricted,
        recovery: "Outside calls are paused in this session by the threat monitor. Continue with work that does not need them, and tell the user what is waiting.",
      },
    };
  }
}

/** The files an outside tool says it saved (`metadata.saved_files`, whole
 *  paths). Taken before the threat check, which can replace the result: the
 *  files are on disk either way. */
function recordSavedFiles(ctx: ToolCallContext): void {
  const saved = ctx.result!.metadata?.saved_files;
  if (!Array.isArray(saved) || !isExternalIngestingTool(ctx.tc.name)) return;
  recordOutsideFile(saved.filter((path) => typeof path === "string"), outsideAddressOf(ctx));
}

/** Where an outside tool's result came from: the page the browser is on, or
 *  the address asked for; "" when the call names none. */
function outsideAddressOf(ctx: ToolCallContext): string {
  const asked = typeof ctx.args.url === "string" ? ctx.args.url : "";
  return outputOf(ctx.tc.name) === "browser-page" ? lastBrowserPageUrl(ctx.sessionId || "default") || asked : asked;
}

// The one limit on a tool result's size: the window-aware cap below, cut and
// spilled by result-spill.ts (tools return their whole result). Large results
// are saved to disk with a preview returned to context, so huge file reads or
// web fetches never blow up the model window and hitting the cap is "continue
// reading from disk", never "the tail is gone".
// Budget applies to error results too: a failing build's multi-MB stderr is
// exactly where huge dumps are most common, and letting it land in the model
// window uncut was the original bug (error path used to be exempt). The error
// envelope (isError/status/metadata) is preserved via spread — only content is
// truncated-with-disk-preview.
// An outside tool's spill file holds outside text, whichever chat reads it.
export function applyBudget(ctx: ToolCallContext): void {
  const result = ctx.result!;
  const cap = resultCapChars(ctx);
  // A file read is cut at a whole line with the offset that continues — its
  // file is the source, so a spill copy only invited reading the copy in a loop.
  const read = ctx.tc.name === "read" && !result.isError ? budgetReadResult(result, cap) : null;
  ctx.result = read ?? { ...result, content: capWithSpill(result.content, cap, (path) => {
    if (isExternalIngestingTool(ctx.tc.name)) recordOutsideSpill(path, outsideAddressOf(ctx));
  }) };
}

/**
 * The files this result showed the session whole, kept for the stale-read
 * guard (tools/shell-sightings.ts, which holds the one definition of "shown").
 * Whose text the result prints is the tool's own statement (`_prints`), or for
 * a shell command the command it ran; nothing is inferred here. Taken after
 * the budget, so a file in the part the budget cut off is not counted.
 */
function recordDeliveredSighting(ctx: ToolCallContext): void {
  const result = ctx.result!;
  if (result.isError || typeof result.content !== "string") return;
  const command = waitsForShellCommand(ctx.tc.name) ? shellCommandOf(ctx.tc.name, ctx.args) : undefined;
  const source = command !== undefined ? { command } : result._prints;
  if (source) recordShown(ctx.sessionId, result.content, source);
}

// The cap is a function of the TARGET WINDOW (context-manager/tool-result-cap.ts),
// not a flat 50k: on a 65,536-token local model two flat-capped results
// overflowed the window inside one step (2026-09-08), where compaction cannot
// help. The model is reached the same way every canonical-loop seam reaches
// it — the op the call belongs to (ctx.operationId -> op-store) through
// resolveOpModel. Dispatches with no op (MCP bridge, ari-kernel, tests) and
// ops whose model cannot be resolved keep the default cap.
//
// Provenance rule, shared with the openai-compat preflight and build-input's
// baseline: a "floor" window is a placeholder for a local model that has not
// loaded yet, not a measurement, so it is NOT sized against — squeezing every
// result to the 4k floor on a phantom 8,192 would cripple the very turn that
// loads the model and reveals the real window. Default cap until the next
// sweep learns it. The manifest allowance is MEASURED from the tools this
// call was dispatched with (ctx.toolMap is the offered set, augmentations
// included) so a 60-tool local session reserves what it actually spends; a
// bare dispatch with no map falls back to the documented allowance.
function resultCapChars(ctx: ToolCallContext): number {
  const ceiling = resultCeilingChars(ctx);
  if (!ctx.operationId) return ceiling;
  try {
    const op = readOp(ctx.operationId);
    const model = op ? resolveOpModel(op) : undefined;
    if (!model) return Math.min(ceiling, DEFAULT_MAX_RESULT_CHARS);
    const window = resolveContextWindow(model);
    if (window.provenance === "floor") return Math.min(ceiling, DEFAULT_MAX_RESULT_CHARS);
    const tools = [...ctx.toolMap.values()].map(t => ({
      name: t.name, description: t.description, parameters: t.parameters,
    }));
    const reserve = resolveOutputReserve(model, window.tokens);
    return tools.length > 0
      ? toolResultCapChars(window.tokens, toolManifestTokens(tools), reserve, ceiling)
      : toolResultCapChars(window.tokens, undefined, reserve, ceiling);
  } catch {
    return ceiling; // sizing is best-effort; never break the call
  }
}

// Each tool's own ceiling: a file read may return a whole spec (25k tokens),
// shell output is kept shorter and spills to disk past it, everything else
// keeps the general ceiling. A window that is unknown or still a placeholder
// never gets more than the general ceiling (resultCapChars).
function resultCeilingChars(ctx: ToolCallContext): number {
  if (ctx.tc.name === "read") return READ_MAX_RESULT_CHARS;
  if (waitsForShellCommand(ctx.tc.name)) return SHELL_MAX_RESULT_CHARS;
  return DEFAULT_MAX_RESULT_CHARS;
}

function firePostHook(ctx: ToolCallContext): void {
  const { tc, args, sessionId, callContext } = ctx;
  const hookEngine = getHookEngine();
  if (!hookEngine.hasHooks || !ctx.allowed) return;
  const result = ctx.result!;
  const hookEvent = result.isError ? "PostToolUseFailure" : "PostToolUse";
  hookEngine.fireDetached({
    event: hookEvent, toolName: tc.name, toolArgs: args,
    ...(result.isError ? { toolError: result.content } : { toolResult: result.content?.slice(0, 2000) }),
    sessionId, callContext,
  });
}

function harvestChip(ctx: ToolCallContext): void {
  // Chip stays in the onEvent channel — the model's tool_result message
  // body is built from result.content only and never sees it. See ToolChip
  // docstring in src/types.ts for why op ids must NOT round-trip through
  // the model's text channel.
  const result = ctx.result!;
  const chip = (result.metadata as { chip?: ToolChip } | undefined)?.chip;
  if (chip && ctx.onEvent) {
    ctx.onEvent({ type: "tool_chip", toolCallId: ctx.tc.id, chip });
  }
}

/** The result's text with the dispatcher's notes on it, placed by the one rule
 *  for a note on a result (result-helpers.ts withNote). One exception, on the
 *  side of the warning: a failure whose own first line is itself shaped like
 *  an instruction stays under the note that warns about it. */
function withDispatchNote(result: ToolResult, note: string): string {
  const lead = failureLead(result, note.length + 1);
  return withNote(result, note, "\n", lead !== "" && screenUntrustedText(lead).finding !== null).content;
}

/** Exported for the envelope contract test: the single/multi image split is
 *  the seam that decides what the model actually SEES from a tool call.
 *  `note` (the result screen's, injection-exposure.ts) is put on the rendered
 *  text only, by the one rule for a note on a result (result-helpers.ts
 *  withNote: it leads output, and follows a failure's own first line); the
 *  result itself keeps the tool's exact output. `after` follows
 *  the tool's output instead: a kept lesson about a failure
 *  (known-failure-note.ts) must not become the result's first line, which is
 *  what the failure nudge, the constraint ledger and the repeat-failure
 *  breaker read as "the error". */
export function shapeMsg(ctx: ToolCallContext, note?: string, after?: string): void {
  const { tc } = ctx;
  const result = ctx.result!;
  const imageData = (result as ToolResultWithImage)._image;
  // A multi-image emitter (video frames) keeps its rendered text: the
  // timestamps saying WHICH second each frame came from live there, and the
  // single-image shortcut below would throw them away.
  const imageSet = imageData ? undefined : (result as ToolResultWithImage)._images;
  // _media (a file PATH the bridge delivers off-box) rides the carry whatever
  // the image case — generate_image emits both _image and _media, and
  // branching the carry per image case silently dropped its delivery. Look
  // tools omit _media, so they stay vision-only.
  // A single image keeps the tool's own text too: what a screenshot covers
  // (its size and monitor, which space:"screenshot" clicks are measured in),
  // the focused window, a device header. Replacing it with a stub dropped all
  // of that, and a model clicking on a two-monitor desktop guessed both.
  const rendered = renderToolResultForModel(note || after
    ? { ...result, content: [note ? withDispatchNote(result, note) : result.content, after].filter(Boolean).join("\n") }
    : result);
  const content = imageData
    ? [rendered, `Image loaded: ${imageData.path}\nQuestion: ${imageData.question}`].filter((t) => t.trim()).join("\n")
    : rendered;
  ctx.msgs.push(toolMessage(tc.id, result, content));
  // _image additionally feeds the model the bytes as a user-vision message.
  if (imageData) {
    ctx.msgs.push({ role: "user", content: [
      { type: "text", text: `[Image from ${imageData.path}] ${imageData.question}` },
      { type: "image_url", image_url: { url: `data:${imageData.mime};base64,${imageData.b64}`, detail: "auto" } },
    ]} as ChatCompletionMessageParam);
  } else if (imageSet && imageSet.length > 0) {
    // ONE message carrying every frame in order — split across messages the
    // model loses that they are a sequence from a single video.
    ctx.msgs.push({ role: "user", content: [
      { type: "text", text: `[${imageSet.length} images from ${tc.name}, in order] ${imageSet[0].question}` },
      ...imageSet.map(img => ({
        type: "image_url" as const,
        image_url: { url: `data:${img.mime};base64,${img.b64}`, detail: "auto" as const },
      })),
    ]} as ChatCompletionMessageParam);
  }
}

function recordUsage(ctx: ToolCallContext, failure: ToolFailureFields | undefined): void {
  logToolUsage({
    tool: ctx.tc.name,
    action: actionOf(ctx.args),
    status: statusOf(ctx.result!),
    durationMs: ctx.startedAt ? Date.now() - ctx.startedAt : undefined,
    sessionId: ctx.sessionId,
    callContext: ctx.callContext,
    failure,
  });
}

// Provenance recording (data-lineage/provenance.ts): a successful write-class
// call that DECLARES its inputs (`args.sources` — the writer schemas grow the
// optional arg in a later chunk) lands exactly ONE record in the deliverable's
// sidecar, here at the canonical audit seam — never per-tool. The recorded
// `file` comes from createTargetPath (create-target-path.ts), the SAME
// per-family mapping the sandbox phase pre-stats with, so provenance and
// task-artifact lineage agree on the deliverable's identity; a call with no
// create-class target records nothing. Runs after evaluateThreat: a
// threat-flipped result is no longer "ok" and records nothing. One rule for
// suppressed executions: a result satisfied WITHOUT the tool executing in
// this invocation (ctx.resultReused — side-effect-journal replay of a
// crash-recovery re-dispatch, or a dedup-cache hit whose reused ok result
// re-enters this phase at the dedup-position audit) records nothing — the
// sidecar has no idempotency key, so re-recording would double-attribute the
// ONE write the original execution already recorded. The 99%
// no-sources call pays one property-existence check; malformed sources
// (string / object / empty array) record nothing and warn nothing —
// appendProvenance's own hygiene also guards, but it isn't even called for
// non-arrays. Sessionless dispatches (no identity to attribute) skip too, so
// appendProvenance's identity-drop warn stays reserved for real wiring bugs.
function recordProvenance(ctx: ToolCallContext): void {
  const { args, sessionId } = ctx;
  if (args.sources === undefined) return;
  if (!Array.isArray(args.sources) || args.sources.length === 0) return;
  if (ctx.resultReused || !sessionId || statusOf(ctx.result!) !== "ok") return;
  try {
    const target = createTargetPath(ctx.tc.name, args);
    if (!target) return;
    appendProvenance({
      ts: new Date().toISOString(),
      sessionId,
      opId: ctx.operationId,
      toolCallId: ctx.tc.id,
      tool: ctx.tc.name,
      action: typeof args.action === "string" ? args.action : undefined,
      file: target,
      // Entry-level hygiene (non-object members, field caps) is
      // appendProvenance's contract — pass the declared entries through.
      sources: args.sources as ProvenanceSource[],
    });
  } catch { /* lineage is best-effort — never break the call */ }
}

// A plugin tool's refusal arrives from outside the type system, so it can name
// no layer. The dispatch boundary attributes it to the plugin that owns the
// tool (layer "plugin", `plugin` its owner id): the chat says which plugin
// refused and the repeat-failure breaker groups by it. "unknown" is left for
// a refusal from nowhere we can name. Exported for the carry test.
export function attributePluginRefusal(ctx: ToolCallContext): void {
  const result = ctx.result!;
  if (statusOf(result) !== "blocked" || isBlockLayer(result.metadata?.layer)) return;
  const owner = getActivePluginToolMetadata(ctx.tc.name)?.ownerId;
  if (owner) ctx.result = withMetadata(result, { layer: "plugin", plugin: owner });
}

export const auditPhase: Phase = async (ctx) => {
  attributePluginRefusal(ctx);
  recordSavedFiles(ctx);
  evaluateThreat(ctx);
  // The budget first: what is recorded as shown is what was delivered.
  applyBudget(ctx);
  recordDeliveredSighting(ctx);
  firePostHook(ctx);
  const failure = failureRecordOf(ctx);
  recordUsage(ctx, failure);
  // The owner's opt-in report list takes the same failures, so a replay or a
  // cached result is never a second one.
  if (failure) recordManualReportFailure(statusOf(ctx.result!), ctx.tc.name, failure.layer, undefined, ctx.operationId);
  recordProvenance(ctx);
  rememberAgentContacts(ctx);
  const media = mediaRefOf(ctx.result!._media);
  ctx.onEvent?.({ type: "tool_end", toolName: ctx.tc.name, toolCallId: ctx.tc.id, result: ctx.result!.content, allowed: ctx.allowed, status: statusOf(ctx.result!), metadata: ctx.result!.metadata, ...(media ? { media } : {}) });
  harvestChip(ctx);
  // Notes that lead the result: another agent's work it touched (claim-clash-gate.ts), then the
  // injection screen. After the result: a lesson the user kept for this exact failure.
  shapeMsg(ctx, [ctx.coordinationNote, screenToolResult(ctx)].filter(Boolean).join("\n") || undefined, knownFailureNote(ctx, failure));
  return CONTINUE;
};
