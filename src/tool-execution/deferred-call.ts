// The one place a call an unattended run could not make without a person is
// parked for the user's yes, and the one place a gate learns the user already
// gave it.
//
// An unattended run (cron, delegated, api), or a chat whose events nobody
// receives (chat-ws/broadcast.ts sessionAttended: no tab, no phone, no caller
// reading the response), has no one to show an approval card to. It does not
// pause: the gate parks the call in the user's inbox (an
// "approval" item, src/inbox/approvals.ts), the model reads that the call is
// waiting there, and the run finishes what it can without it. On Approve the
// inbox runs that exact call through this pipeline again (approved-call.ts)
// under a one-shot grant: every gate re-runs, and each gate that would park,
// refuse or prompt for want of a person takes the grant instead
// (takeUserGrant). The gates that park: the approval phase's unattended
// branch (require-approval.ts), the secret_env card (secret-env-approval.ts),
// the unattended shell gate (run-sandboxed.ts), and every gate inside a tool
// that marks its refusal `needsUser` (tools/result-helpers.ts): the browser's
// sensitive-page, download-release and CAPTCHA gates (browser-tools/gates.ts)
// and the first use of a vault secret at a new destination
// (secret-destination-gate.ts: the credential fill, http_request,
// connector_create, email_setup). Those
// cannot reach the inbox themselves, so run-sandboxed.ts parks their result
// (parkNeedsUser) and hands them the user's grant as `_userGrant`.
//
// The parked result stays status "blocked": statusOf, the renderers, the
// phone and the loop guards read that status. What marks it parked is the
// structured `metadata.deferredTo` (the inbox item id), which the block record
// carries to the loop (block-record.ts) — never the refusal's wording.

import type { ToolCallContext } from "./context.js";
import { sessionWorkRootOf } from "../workspace/paths.js";
import type { ToolResult } from "../types.js";
import { getApprovalManager } from "../approval-manager.js";
import { commandAnswer, type Consent } from "../autonomy/agent-in-command.js";
import { chatUnattended, isHeadlessSession } from "../chat-ws/broadcast.js";
import { readOp } from "../ops/op-store.js";
import { OP_TYPE, ofAutonomousBuild } from "../ops/op-types.js";
import { peerRunLabel, runLabel } from "../inbox/producers.js";
import { inboxApprovalRequest } from "../inbox/approvals.js";
import { isEvidenceArg } from "../memory/evidence-args.js";
import { maskedQuote } from "../memory/write-safely.js";
import type { DeferredGrant } from "../inbox/types.js";
import { cronJobIdOf } from "../cron/cron-session.js";
import { takeNeedsUser } from "../tools/result-helpers.js";
import { peerAsker } from "./who-asked.js";

const PARKED_TEXT =
  "This call is now waiting in the user's inbox for their yes; if they approve it, it runs then, on its own. " +
  "Do not try it again or another way: continue the rest of the task without it, and say in your report that it is waiting for the user's approval.";
const PARKED_RECOVERY =
  "The call is parked in the user's inbox. Continue the rest of the task without it and mention it in your report.";

/** The run, as the item names it. A run a peer this machine serves asked for
 *  is named by the peer, never by its task: the task is the peer's message,
 *  or the agent's retelling of it, and the owner must not read a request
 *  someone else wrote as the run's own name. */
function jobLabel(ctx: ToolCallContext, asker: string | null): string {
  let op: ReturnType<typeof readOp> = null;
  try { op = ctx.operationId ? readOp(ctx.operationId) : null; } catch { /* unreadable op: name the run by its context alone */ }
  const scheduled = op?.type === OP_TYPE.scheduledMission || ctx.callContext === "cron";
  const kind = scheduled ? "Scheduled job" : ctx.callContext === "local" ? "Chat" : "Background task";
  return asker ? peerRunLabel(kind, asker) : runLabel(kind, op?.task ?? "");
}

/**
 * The call is a build's own agent's, a builder's or a reviewer's
 * (ops/op-types.ts ofAutonomousBuild). An
 * autonomous build never waits on its owner (Peter, 2026-11-28: "autonomous
 * cant have workers waiting for us"), so nothing of a worker's is parked in
 * the inbox or sent to the phone: the worker is refused, told nobody will be
 * asked, and names what only the owner can do in its chunk report, which is
 * how the build's owed list is made.
 */
export function buildWorkerCall(ctx: Pick<ToolCallContext, "operationId">): boolean {
  if (!ctx.operationId) return false;
  try { return ofAutonomousBuild(readOp(ctx.operationId)); } catch { return false; /* unreadable op: not known to be a build's */ }
}

/**
 * A build worker's call that would have asked a person, which the build
 * settles itself and runs: a profile's "ask", or policy reasons every one of
 * which is the build's own (approval-card-text.ts addApprovalReason). Never a
 * memory promotion, and never a reason that is the owner's alone.
 */
export function buildRunsUnasked(ctx: Pick<ToolCallContext, "operationId" | "policyApprovalReason" | "approvalReasonsBuildRuns">, promotion: boolean): boolean {
  if (promotion || !buildWorkerCall(ctx)) return false;
  return ctx.policyApprovalReason ? ctx.approvalReasonsBuildRuns === true : true;
}

/** What a refused build worker is told in place of "ask the user". */
export const BUILD_WORKER_REFUSAL =
  "This is an autonomous build: the call will not run and nobody will be asked. Do the work another way if there is one. " +
  "If only the owner can do it, finish everything else and name it in your chunk report as something the owner must do.";

/**
 * What a run with nobody to ask is told to do about a call it could not make.
 * `everyProfile`: the reason asks a person under every autonomy profile, so
 * pointing at a looser profile would change nothing.
 */
export function unattendedAdvice(ctx: Pick<ToolCallContext, "operationId">, everyProfile: boolean): string {
  if (buildWorkerCall(ctx)) return BUILD_WORKER_REFUSAL;
  return everyProfile
    ? "It is refused under every profile: run it from a chat, where you can approve it."
    : "Run this under the Autonomous profile (or pin a per-job profile) to allow it.";
}

/** A person can answer a card on this run. A cron, delegated or API run has
 *  no one; a chat turn whose events nobody receives (chat-ws/broadcast.ts
 *  chatUnattended) has no one now, and waiting the card's window for them
 *  only idles the run. */
export function attendedRun(ctx: Pick<ToolCallContext, "callContext" | "sessionId">): boolean {
  return ctx.callContext === "local" && !(ctx.sessionId && chatUnattended(ctx.sessionId));
}

/** The run the card could not reach, for a refusal's wording. */
export function nobodyWatching(ctx: Pick<ToolCallContext, "callContext">): string {
  return ctx.callContext === "local" ? "no one is attached to this chat" : `no one is watching this ${ctx.callContext} run`;
}

/** The model's arguments as the inbox keeps them, to run on the user's yes. They run
 *  as they are, but for a secret in the quote a memory save rests on: no write gate
 *  judges a quote, and the card does not show it, so it is masked before it is kept. */
function argsToKeep(ctx: ToolCallContext): Record<string, unknown> {
  const masked = (value: unknown): unknown =>
    typeof value === "string" ? maskedQuote(value) : Array.isArray(value) ? value.map(masked) : value;
  return Object.fromEntries(Object.entries(ctx.args).filter(([name]) => !name.startsWith("_"))
    .map(([name, value]) => [name, isEvidenceArg(ctx.tc.name, name) ? masked(value) : value]));
}

/** Park this call in the user's inbox. Returns the item id, or null when
 *  nothing was parked: an attended run (it shows a card instead), a harness
 *  run that is not the user's job, a card Agent in Command refuses instead
 *  of asking (`consent`: a credential going out), a call that uses a pasted
 *  secret (it would be kept with it), or an inbox that could not record it. */
export function deferUnattendedCall(ctx: ToolCallContext, reason: string, grant?: DeferredGrant, consent: Consent = "action"): string | null {
  if (attendedRun(ctx) || commandAnswer(consent, ctx) === "refuse") return null;
  // Harness runs (skill review, dreaming, evals) are not the user's jobs.
  if (ctx.sessionId && isHeadlessSession(ctx.sessionId)) return null;
  if (buildWorkerCall(ctx) || ctx.usesPastedSecret) return null;
  const cronJobId = cronJobIdOf(ctx.sessionId);
  const asker = peerAsker(ctx);
  const workRoot = sessionWorkRootOf(ctx.sessionId);
  const item = inboxApprovalRequest({
    toolName: ctx.tc.name,
    args: argsToKeep(ctx),
    callContext: ctx.callContext,
    reason,
    jobLabel: jobLabel(ctx, asker),
    ...(asker ? { askedBy: asker } : {}),
    ...(ctx.callerRole ? { callerRole: ctx.callerRole } : {}),
    ...(cronJobId ? { cronJobId } : {}),
    ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
    ...(workRoot ? { workRoot } : {}),
    ...(ctx.operationId ? { opId: ctx.operationId } : {}),
    ...(ctx.runId ? { runId: ctx.runId } : {}),
    ...(grant ? { grant } : {}),
  });
  return item?.id ?? null;
}

/**
 * The model's result for a call a gate could not run unattended: parked in
 * the inbox when it can be (the gate's own `reason`, then where the call
 * went), else the gate's `refusal` unchanged. `modelNote` is gate detail for
 * the model only (a publish review), kept out of the user's inbox; `grant` is
 * what the user's yes keeps beyond the call, for the item's wording.
 */
export function parkOrRefuse(ctx: ToolCallContext, reason: string, refusal: ToolResult, modelNote = "", grant?: DeferredGrant, consent: Consent = "action"): ToolResult {
  const itemId = deferUnattendedCall(ctx, reason, grant, consent);
  if (!itemId) return refusal;
  // The gate's user hint described a refusal ("relax the rule ..."); nothing
  // is refused here, the call is waiting, and the text says so.
  const { userHint: _refusalHint, ...gateMetadata } = refusal.metadata ?? {};
  return {
    content: `${reason}\n\n${PARKED_TEXT}${modelNote ? `\n\n${modelNote}` : ""}`,
    isError: true,
    status: "blocked",
    metadata: { ...gateMetadata, layer: "approval", deferredTo: itemId, recovery: PARKED_RECOVERY },
  };
}

/**
 * A tool's own refusal for want of a person (`metadata.needsUser`), parked the
 * way a pipeline gate's is; any other result, or an attended run, unchanged
 * apart from the mark, which the model never needs.
 */
export function parkNeedsUser(ctx: ToolCallContext, result: ToolResult): ToolResult {
  const marked = takeNeedsUser(result);
  if (!marked) return result;
  return parkOrRefuse(ctx, marked.reason, marked.result, "", marked.grant, marked.secret ? "vault-secret" : "action");
}

/**
 * The user's one-shot yes to this exact call, if the inbox gave one for this
 * dispatch (approval-call-grants.ts). The first gate that asks consumes it and
 * marks the call approved by the user (the threat engine reads that); later
 * gates in the same dispatch see the same grant. Returns the grant id.
 */
export function takeUserGrant(ctx: ToolCallContext): string | null {
  if (ctx.userGrantId) return ctx.userGrantId;
  const grantId = getApprovalManager().callGrants.take(ctx.sessionId || "default", ctx.tc.name, ctx.args);
  if (!grantId) return null;
  ctx.userGrantId = grantId;
  ctx.approvedByUser = true;
  return grantId;
}
