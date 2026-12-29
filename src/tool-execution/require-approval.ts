// Approval phase: profile-gated user consent for tool calls. Branches on the
// four-valued Decision from the active autonomy profile. In an unattended run
// (cron/delegated) there is no human to prompt, so the profile IS the
// authorization contract: "ask" tiers block, and only "allow" /
// "allow-with-rollback" proceed. Run such a job under Autonomous (or pin a
// per-job profile) to grant the tiers it needs.

import { USER_HINTS, type ToolResult } from "../types.js";
import { commandAnswer, commandGrantId, consentOfRisk, inCommand, strongerConsent, type Consent } from "../autonomy/agent-in-command.js";
import { classifyToolRisk, type ToolRisk } from "../autonomy/risk.js";
import {
  type ApprovalDenyReason,
  type ApprovalOutcome,
  getApprovalManager,
  getCallDecision,
  getRiskDecision,
  decisionRequiresPrompt,
  decisionDenies,
  applyIrreversibleFloor,
  destructiveOperationReason,
} from "../approval-manager.js";
import type { Phase, ToolCallContext } from "./context.js";
import type { MemoryPromotionRequest } from "../memory/promotion-gate.js";
import type { ActionPreview } from "../types/server-events.js";
import { terminate, CONTINUE } from "./context.js";
import {
  cleanTurnForModelSelfSave,
  describePromotionForHuman,
  isFactDbPromotion,
  savesOwnStatements,
  stampApprovedMemoryPromotion,
  stampCleanModelPromotion,
  stampTaintedModelPromotion,
  stampTrustedSitePromotion,
  stampAgentOwnNotesPromotion,
  taintedPromotionQuotaExhausted,
} from "../memory/promotion-gate.js";
import { memoryPromotionRequestOf, promotionCardArgs } from "./memory-promotion-request.js";
import { externalSourcesOf, hasExternalIngestion } from "../data-lineage/external.js";
import { boundAgentNotesFree, boundAgentOf, boundAgentReadOnlyTrusted, boundAgentTrustOffer } from "../session/agent-binding.js";
import { agentNotesChatGrant, grantAgentNotesForChat } from "../memory/agent-note-chat-grant.js";
import { AGENT_NOTES_TARGET } from "../memory/agent-notes.js";
import { sessionExposed } from "./injection-exposure.js";
import { classifyShellTier, isShellTierTool } from "./shell-approval-tier.js";
import { getSandboxStatus } from "../sandbox/index.js";
import { takeUnnamedDeleteDecision, UNNAMED_DELETE_DECLINED_TEXT, UNNAMED_DELETE_USE_TRASH_TEXT } from "./unnamed-delete-gate.js";
import { secretEnvGate } from "./secret-env-approval.js";
import { createLogger } from "../logger.js";
import { attendedRun, buildRunsUnasked, nobodyWatching, parkOrRefuse, takeUserGrant, unattendedAdvice } from "./deferred-call.js";
import { publishOperations } from "../publish-operation.js";
import { chatTurnOf } from "./chat-consent.js";
import { shellTreeDeleteScope } from "./tree-delete-scope.js";
import { approvalCardText } from "./approval-card-text.js";
import { publishReviewGate } from "./publish-review-gate.js";
import { reviewCardContext, reviewNoteForModel, reviewPreview } from "./publish-review-text.js";
import { rememberApprovedPrivateShares } from "./private-content-gate.js";
import { rememberApprovedControlFiles } from "./control-file-gate.js";
import { asksForPastedSecret, rememberApprovedPastedSecrets } from "./pasted-secret-gate.js";
import type { Decision } from "../autonomy/profiles.js";
import { driveSpeaksFor } from "../drive-mode/index.js";

const logger = createLogger("tool-execution.require-approval");

const STRICTNESS: Record<Decision, number> = { allow: 0, "allow-with-rollback": 1, ask: 2, deny: 3 };
function stricterDecision(a: Decision, b: Decision): Decision {
  return STRICTNESS[a] >= STRICTNESS[b] ? a : b;
}

/**
 * A call that needs a person, in a run with nobody to ask. A build worker's
 * runs when the build can settle the question itself (deferred-call.ts
 * buildRunsUnasked). Anything else is refused, and parked in the user's inbox
 * when the run is one of theirs.
 */
function withoutAPerson(ctx: Parameters<Phase>[0], promotion: boolean, policyRequiresPrompt: boolean): ReturnType<typeof terminate> | typeof CONTINUE {
  if (buildRunsUnasked(ctx, promotion)) {
    logger.info(`[approval] build worker runs ${ctx.tc.name} unasked: ${ctx.policyApprovalReason ?? "the profile's ask"}`);
    return CONTINUE;
  }
  const reason =
    `BLOCKED (unattended): ${ctx.tc.name} needs human approval` +
    `${promotion ? " because risky content cannot become durable memory without explicit user approval" : ctx.policyApprovalReason ? ` because ${ctx.policyApprovalReason}` : " under the active autonomy profile"}, ` +
    `but ${nobodyWatching(ctx)}.`;
  const reviewNote = ctx.publishReview ? reviewNoteForModel(ctx.publishReview) : "";
  const refusal: ToolResult = {
    content: `${reason} ${unattendedAdvice(ctx, policyRequiresPrompt)}` +
      (reviewNote ? `\n\n${reviewNote}` : ""),
    isError: true,
    status: "blocked",
    metadata: {
      layer: "approval", userHint: USER_HINTS.policy,
      recovery: "Nobody can approve this here. Report what you needed to do and why, so the user can do it or run it from a chat, and continue with the rest of the work.",
    },
  };
  return terminate(ctx, { rendered: "model", result: parkOrRefuse(ctx, reason, refusal, reviewNote), allowed: false });
}

/**
 * Nothing about the call asks for a person, or the person already said it:
 * a drive chat's own `computer` call, which the user is speaking while they
 * watch it happen (drive-mode/ driveSpeaksFor). Every other path to a card
 * stays: a profile that denies the call was refused above, before this.
 */
function runsWithoutACard(ctx: Parameters<Phase>[0], policyRequiresPrompt: boolean, decision: Decision): boolean {
  if (!policyRequiresPrompt && !decisionRequiresPrompt(decision)) return true;
  if (!driveSpeaksFor(ctx.sessionId, ctx.tc.name, ctx.args)) return false;
  logger.info(`[approval] drive chat runs ${ctx.tc.name} unasked: the user's spoken command is the approval (${(ctx.policyApprovalReason ?? "the profile's ask").replace(/\s+/g, " ").slice(0, 160)})`);
  return true;
}

/** The gate's reason this call needs a person, in one sentence. */
function whyAPersonIsAsked(ctx: Parameters<Phase>[0], promotion: boolean, destructive: string | null | undefined): string {
  if (promotion) return "risky content cannot become durable memory without explicit user approval";
  if (ctx.policyApprovalReason) return ctx.policyApprovalReason;
  return destructive ? `irreversible operation (${destructive}) needs confirmation` : "the active autonomy profile says ask";
}

/** What the yes to this card settles for the calls after it. */
function rememberTheYes(ctx: Parameters<Phase>[0]): void {
  rememberApprovedPrivateShares(ctx);
  rememberApprovedControlFiles(ctx);
  rememberApprovedPastedSecrets(ctx);
}

/** One log line per card, naming the gate that asked and never the call's
 *  arguments (a command can hold a pasted token): the durable record keeps
 *  only the tool's name, so a card could not be traced to its cause. */
function logCard(ctx: Parameters<Phase>[0], need: string): void {
  logger.info(`[approval] card: ${ctx.tc.name} sess=${ctx.sessionId ?? "default"}${ctx.operationId ? ` op=${ctx.operationId}` : ""}: ${need.replace(/\s+/g, " ").slice(0, 200)}`);
}

/**
 * The memory saves that need no card, each stamped with why: the owner's own
 * words, the model's own reasoning on a clean session, or a personal
 * agent that read only sites its user trusts it to learn from. True when the
 * save was stamped and may go on; false falls through to the rules after.
 */
function savesWithoutACard(ctx: ToolCallContext, promotion: MemoryPromotionRequest, sessionClean: boolean): boolean {
  const prior = ctx.priorMessages as unknown[] | undefined;
  // Clean-session model self-save: on a session that never ingested external
  // (untrusted off-box) content — and whose current turn carries no
  // external-untrusted marker anywhere, tool results included — the model may
  // promote its own reasoning without a human click, there being nothing
  // laundered to guard against. Memory prompts therefore only appear once a
  // session has touched off-box content (web/browser/MCP/email); that
  // session-level taint OR a turn-level untrusted marker falls the promotion
  // through to interactive approval, same as any risky one. What is word for
  // word the user's own statement (promotion-gate.ts savesOwnStatements) needs
  // only the clean session: a marker elsewhere in the turn put nothing in it.
  if (sessionClean && (savesOwnStatements(promotion) || cleanTurnForModelSelfSave(prior))) {
    stampCleanModelPromotion(ctx.args, promotion);
    return true;
  }
  // A personal agent whose session read only sites its user trusts it to learn
  // from (agents/personal-trusted-sites.ts) saves without a card. Any other
  // outside read in the session, or none named, falls through to the rules after.
  if (!sessionClean && boundAgentReadOnlyTrusted(ctx.sessionId, externalSourcesOf(ctx.sessionId || "default"))) {
    stampTrustedSitePromotion(ctx.args, promotion);
    return true;
  }
  // A personal agent keeps its own notes without asking, in its chat and in
  // its scheduled runs, unless the user turned that off for it
  // (agents/types.ts notesAskFirst). Only its own notes, and never after its
  // session read a planted-looking instruction: that save asks.
  if (promotion.target === AGENT_NOTES_TARGET && boundAgentNotesFree(ctx.sessionId) && !sessionExposed(ctx.sessionId || "default")) {
    stampAgentOwnNotesPromotion(ctx.args, promotion);
    return true;
  }
  // A personal agent's notes ask once per chat (memory/agent-note-chat-grant.ts):
  // the user's yes to one covers the agent's later notes in this chat.
  const chatGrant = ctx.sessionId ? agentNotesChatGrant(ctx.sessionId, promotion.target) : undefined;
  if (chatGrant && boundAgentOf(ctx.sessionId)) {
    stampApprovedMemoryPromotion(ctx.args, promotion, chatGrant);
    return true;
  }
  return false;
}

/** What an approval card shows, and, on a save card in a personal agent's
 *  chat, the choice to trust what it read (agents/personal-trusted-sites.ts). */
type CardText = { context: string; preview?: ActionPreview; offer?: { label: string; take: () => void } };

/** The card for a memory save: what is saved and why it asks, and in a
 *  personal agent's chat that read only sites, "Always trust <site> for <agent>". */
function promotionCard(ctx: ToolCallContext, promotion: MemoryPromotionRequest): CardText {
  const read = externalSourcesOf(ctx.sessionId || "default");
  const offer = boundAgentTrustOffer(ctx.sessionId, read);
  return { context: describePromotionForHuman(promotion, read, !!boundAgentOf(ctx.sessionId)), ...(offer ? { offer } : {}) };
}

/** The user said yes to a memory save: stamp it with their grant, let it
 *  cover a personal agent's later notes in this chat, and take the card's
 *  trust offer if they chose it. */
function acceptedSave(ctx: ToolCallContext, promotion: MemoryPromotionRequest, outcome: ApprovalOutcome, card: CardText): void {
  if (!outcome.grantId) throw new Error("approved memory promotion missing canonical grant id");
  stampApprovedMemoryPromotion(ctx.args, promotion, outcome.grantId);
  if (ctx.sessionId && boundAgentOf(ctx.sessionId)) grantAgentNotesForChat(ctx.sessionId, promotion.target, outcome.grantId);
  if (outcome.offerTaken) card.offer?.take();
}

function blockUnapprovedCall(ctx: ToolCallContext, content: string, recovery: string) {
  const result: ToolResult = {
    content,
    isError: true,
    status: "blocked",
    metadata: { layer: "approval", userHint: USER_HINTS.policy, recovery },
  };
  return terminate(ctx, { rendered: "model", result, allowed: false });
}

export const requireApprovalPhase: Phase = async (ctx) => {
  const commanded = inCommand(ctx);
  const promotion = memoryPromotionRequestOf(ctx);
  const sessionClean = !hasExternalIngestion(ctx.sessionId || "default");
  // An irreversible operation is RECLASSIFIED to the profile's destructive
  // tier and re-decided there — so `bash rm -rf` is decided by the
  // destructive rule (not the coarse shell grant), while a profile that
  // explicitly allows destructive (Power/Autonomous — "autonomous for
  // everything except money and secrets") runs it without a prompt. The
  // profile table is the single source of truth; there is no confirm floor
  // above it.
  const destructive = destructiveOperationReason(ctx.tc.name, ctx.args, shellTreeDeleteScope(ctx.tc.name, ctx.args, ctx.sessionId));
  const risk: ToolRisk = destructive ? "destructive" : classifyToolRisk(ctx.tc.name);
  let decision = destructive
    ? getRiskDecision("destructive", ctx.sessionId, ctx)
    : getCallDecision(ctx.tc.name, ctx.args, ctx.sessionId, ctx);
  // A call that PUBLISHES (git push, deploy, package publish, release) is
  // reclassified to the profile's "publish" row the same way; a force-push is
  // both, and the stricter row wins. One lex of the command for shell calls,
  // one Set lookup for everything else.
  const publishOps = publishOperations(ctx.tc.name, ctx.args);
  if (publishOps.length > 0) {
    const publishDecision = getRiskDecision("publish", ctx.sessionId, ctx);
    decision = destructive ? stricterDecision(decision, publishDecision) : publishDecision;
  }

  // Irreversible-action floor: in an interactive run, force one confirm before a
  // truly-unrecoverable shell op (rm -rf, dd, force-push, …) even if the profile
  // would allow it silently. Unattended runs stay governed by the profile, and
  // so does Agent in Command, whose point is that nothing routine asks.
  if (ctx.callContext === "local" && !commanded) {
    decision = applyIrreversibleFloor(decision, ctx.tc.name, ctx.args, chatTurnOf(ctx.priorMessages), shellTreeDeleteScope(ctx.tc.name, ctx.args, ctx.sessionId));
  }

  if (decisionDenies(decision)) return profileDenied(ctx, commanded);

  // Un-named delete floor (unnamed-delete-gate.ts). The batch pre-pass in
  // executeToolCalls already showed the user ONE card listing every file this
  // turn wants to delete that they did not name; here each call only collects
  // its answer. Placed AFTER the profile hard-deny above — a profile that
  // denies destructive still wins — and an approval here stands in for the
  // profile's own destructive prompt: the user just confirmed this exact
  // delete, so asking again would be the second card for one decision.
  const unnamedDelete = takeUnnamedDeleteDecision(ctx.tc.id);
  if (unnamedDelete && !(unnamedDelete.approved && asksForPastedSecret(ctx))) {
    if (unnamedDelete.approved) return CONTINUE;
    const declined = unnamedDelete.reason === "declined";
    const result: ToolResult = {
      content: declined
        ? UNNAMED_DELETE_DECLINED_TEXT
        : unnamedDelete.reason === "use-delete-file"
        ? UNNAMED_DELETE_USE_TRASH_TEXT
        : `NOT RUN: this ${ctx.tc.name} call needs the user's confirmation, and none was given — nobody could be asked, or the question went unanswered. Do not assume consent; ask the user which files or folders they want deleted.`,
      isError: true,
      status: declined ? "declined" : "blocked",
      metadata: {
        layer: "approval", userHint: declined ? USER_HINTS.declined : USER_HINTS.policy,
        recovery: declined
          ? "The user said no to this delete. Do not retry it or delete another way; continue with the rest of the request."
          : "Ask the user which files or folders they want deleted, by name, before deleting anything.",
      },
    };
    return terminate(ctx, { rendered: "model", result, allowed: false });
  }

  // Pre-publish review (publish-review-gate.ts): a fresh-context model reviews
  // exactly what this call would ship. RED, a review that could not run
  // (FAILED / UNKNOWN), and a publish in the call that could not be reviewed
  // stop it here — with the review as the result, and in an interactive run an
  // always-ask card ("Push anyway" / "Push unreviewed") whose yes stands in for
  // every prompt below about running THIS call (the unnamed-delete precedent
  // above). AMBER and GREEN covering every publish, and EMPTY, fall through to
  // the profile.
  let publishOverridden = false;
  if (publishOps.length > 0) {
    const gate = await publishReviewGate(ctx, publishOps);
    if (gate.kind === "block") return terminate(ctx, { rendered: "model", result: gate.result, allowed: false });
    ctx.publishReview = gate.review;
    publishOverridden = gate.overridden;
  }

  // A vault secret handed to a command (secret_env) is the profile's
  // `secrets` rule, decided before any fast path (secret-env-approval.ts).
  const secretUse = await secretEnvGate(ctx);
  if (secretUse.kind === "blocked") return terminate(ctx, { rendered: "model", result: secretUse.result, allowed: false });
  if (secretUse.kind === "denied") {
    return terminate(ctx, { rendered: "model", result: buildDenialResult(ctx.tc.name, secretUse.reason), allowed: false });
  }
  if (publishOverridden && !asksForPastedSecret(ctx)) return CONTINUE;

  // Tier-0 shell fast-path — the biggest autonomy win. A genuinely-safe shell
  // command (effectively-confined sandbox, in scope, EVERY chain segment's
  // resolved argv[0] in the read-only/build/test SAFE_BIN set) auto-allows with
  // NO prompt, even on a profile whose shell tier is "ask" (Safe). This bypasses
  // ONLY the interactive profile prompt: the SecurityLayer denylist / egress /
  // network-argv0 / rm-floor / file-access boundary already ran in
  // enforcePolicyPhase's runPreDispatch BEFORE this phase, so a blocked command
  // never arrives here — tier-0 cannot resurrect a denied command. Placed AFTER
  // the profile hard-deny above (a profile that DENIES shell still wins) and
  // guarded so it never overrides a destructive op, a policy-required approval,
  // or a memory promotion. Interactive-only (callContext==="local"): unattended
  // runs stay governed by the profile + unattended-shell-gate, unchanged.
  //
  // The kernel is NOT a second prompt here: its `approve-shell` policy resolves
  // through onApprovalRequired (lifecycle.ts) which returns true unconditionally,
  // so the kernel never prompts/blocks shell — this require-approval phase is the
  // sole shell-prompt gate, and a tier-0 CONTINUE here yields ZERO prompts
  // end-to-end. (The tier classifier lives in src/ and cannot be imported by the
  // separate arikernel package without a dependency cycle / a forked SAFE_BIN
  // list, so the tier is enforced HERE, where the classifier + sandbox signal +
  // profile all live.)
  if (
    ctx.callContext === "local" &&
    !destructive &&
    publishOps.length === 0 &&
    !ctx.policyApprovalReason &&
    !promotion &&
    isShellTierTool(ctx.tc.name) &&
    typeof ctx.args.command === "string" &&
    classifyShellTier(ctx.args.command, { sandboxConfined: getSandboxStatus().confined }) === 0
  ) {
    return CONTINUE;
  }

  if (promotion && savesWithoutACard(ctx, promotion, sessionClean)) return CONTINUE;

  // Tainted (or taint-marked-turn) FACT-DB promotion: proceeds without a
  // human click — in chat and unattended runs alike — stamped with the
  // `:tainted-external` provenance the sink persists and recall renders as
  // untrusted (fact-provenance-label.ts). No approval is needed because no
  // trust is being promoted: the saved fact stays exactly as untrusted as
  // the external content it may paraphrase. Non-fact targets (profile files,
  // project briefs, daily log) cannot carry per-item provenance, so they
  // fall through to interactive approval as before.
  if (promotion && isFactDbPromotion(promotion)) {
    const quotaSession = ctx.sessionId || "default";
    if (taintedPromotionQuotaExhausted(quotaSession)) {
      const result: ToolResult = {
        content:
          `BLOCKED: ${ctx.tc.name} hit this session's tainted-memory write quota. ` +
          `This session has read external content and already saved the maximum number of unreviewed facts. ` +
          `Stop saving; existing facts are unaffected.`,
        isError: true,
        status: "blocked",
        metadata: {
          layer: "approval", userHint: USER_HINTS.policy,
          recovery: "Save no more facts in this session. If something you meant to save matters, tell the user in your reply.",
        },
      };
      return terminate(ctx, { rendered: "model", result, allowed: false });
    }
    stampTaintedModelPromotion(ctx.args, promotion);
    return CONTINUE;
  }

  const policyRequiresPrompt = !!ctx.policyApprovalReason || !!promotion;
  if (runsWithoutACard(ctx, policyRequiresPrompt, decision)) return CONTINUE;

  // The user's yes to this exact call, given from the inbox (deferred-call.ts),
  // answers this card in any run, alwaysAsk ones included.
  const granted = takeUserGrant(ctx);
  const consent: Consent = strongerConsent(ctx.approvalReasonConsent, decisionRequiresPrompt(decision) ? consentOfRisk(risk) : "action");
  const answered = granted ? null : answerInCommand(ctx, consent, promotion);
  if (answered) return answered;

  // Unattended run, or a chat nobody is attached to: no human to prompt. The
  // profile says "ask" and nothing authorized it, so it does not silently run
  // (this is the load-bearing guarantee for cron/delegated runs): the call is
  // parked in the user's inbox and the run goes on without it. A policy
  // reason or a memory promotion asks a person under every profile, so the
  // fallback refusal never points at a looser profile, a switch that changes
  // nothing.
  if (!granted && !attendedRun(ctx)) return withoutAPerson(ctx, !!promotion, policyRequiresPrompt);
  // Interactive context but NO event sink: there is no channel to render an
  // approval card through, so an answer can never arrive. Everything past the
  // nothing-to-approve fast-path above REQUIRES a prompt (policy rule, memory
  // promotion, destructive op, or a profile "ask" tier) — continuing here
  // would let a sink-less "local" dispatch confirm its own gated call, the
  // exact inversion of the unattended guarantee above (a silent run can never
  // confirm its own exfil). Both live local dispatchers construct their event
  // sinks unconditionally, so this is unreachable today; the block pins the
  // invariant against the next "local" caller that forgets one. (Calls with
  // nothing to approve never reach here — the fast-path above already
  // continued — so the legitimate sink-less local dispatch is unaffected.)
  const need = whyAPersonIsAsked(ctx, !!promotion, destructive);
  if (!granted && ctx.onEvent) logCard(ctx, need);
  if (!granted && !ctx.onEvent) {
    const result: ToolResult = {
      content:
        `BLOCKED: ${ctx.tc.name} requires approval (${need}), but no approval channel ` +
        `exists on this dispatch — refusing rather than proceeding silently.`,
      isError: true,
      status: "blocked",
      metadata: {
        layer: "approval", userHint: USER_HINTS.policy,
        recovery: "Tell the user this needs their approval and this session cannot show the card; they can run it from a chat. Continue with the rest of the request.",
      },
    };
    return terminate(ctx, { rendered: "model", result, allowed: false });
  }

  // After an override the card asks what is left; beside a review it asks both.
  const review = publishOverridden ? undefined : ctx.publishReview;
  const card: CardText = promotion ? promotionCard(ctx, promotion) : approvalCardText({
    toolName: ctx.tc.name, args: ctx.args, sessionId: ctx.sessionId, destructive, policyReason: ctx.policyApprovalReason, line: ctx.approvalContext,
    review: review ? { context: `${asksForPastedSecret(ctx) ? `${ctx.policyApprovalReason} ` : ""}${reviewCardContext(publishOps[0], review, ctx.approvalContext)}`, preview: reviewPreview(publishOps[0], review) } : undefined,
  });
  const outcome: ApprovalOutcome = granted ? { approved: true, grantId: granted } : !ctx.onEvent ? { approved: false } : await getApprovalManager().requestApprovalDetailed({
    toolName: ctx.tc.name,
    toolCallId: ctx.tc.id,
    sessionId: ctx.sessionId || "default",
    ...(card.preview ? { preview: card.preview } : {}), context: card.context, ...(card.offer ? { offer: card.offer.label } : {}),
    args: promotion ? promotionCardArgs(promotion) : ctx.args,
    alwaysAsk: !!destructive || policyRequiresPrompt,
    // Canonical op id (chat-tool-dispatcher threads opts.opId through
    // executeToolCalls as `operationId`): keys the durable pendingApproval
    // column + canonical events. Absent on non-op dispatches.
    opId: ctx.operationId,
    consent, callContext: ctx.callContext,
    emit: ctx.onEvent,
  });
  if (outcome.approved) {
    ctx.approvedByUser = true;
    if (promotion) acceptedSave(ctx, promotion, outcome, card);
    rememberTheYes(ctx);
    return CONTINUE;
  }

  // The denial reason decides the status — only an actual human "no" is
  // `declined`. A timed-out or torn-down card was never answered, and a card
  // superseded by a chat reply means "read the message"; both stay `blocked`
  // (absent/deferred human ≠ human said no). Profile-deny and unattended
  // branches above are also `blocked`. Exhaustive on purpose: an unknown or
  // missing reason must NEVER fabricate "declined by user" — the default is
  // a neutral blocked result (no producer emits undefined today; this guards
  // the next resolution path someone adds).
  const result: ToolResult = buildDenialResult(ctx.tc.name, outcome.reason);
  if (review) result.content += `\n\n${reviewNoteForModel(review)}`;
  return terminate(ctx, { rendered: "model", result, allowed: false });
};

/** What the model reads when Agent in Command refuses a call outright. */
const COMMAND_SECRET_REFUSAL = (toolName: string) =>
  `BLOCKED in Agent in Command: ${toolName} would hand over a stored secret or a credential file, or send what looks like personal data, and this mode refuses that without asking.`;
const COMMAND_SECRET_RECOVERY =
  "Do not retry it another way. Tell the user what needed the secret or data, so they can do it themselves; continue with the rest of the request.";

/** The profile denies this kind of call: under Agent in Command that is its secrets row. */
function profileDenied(ctx: ToolCallContext, commanded: boolean) {
  return commanded
    ? blockUnapprovedCall(ctx, COMMAND_SECRET_REFUSAL(ctx.tc.name), COMMAND_SECRET_RECOVERY)
    : blockUnapprovedCall(ctx, `BLOCKED by profile: ${ctx.tc.name} (risk class denied)`,
      "The user's autonomy profile does not allow this kind of action. Tell them what you wanted to do: they can do it, or allow it in Settings → Security → Autonomy. Continue with the rest of the request.");
}

/**
 * Agent in Command decides the card itself, attended or not: it answers yes,
 * or refuses one about a stored secret; a purchase asks as before (null).
 */
function answerInCommand(ctx: ToolCallContext, consent: Consent, promotion: MemoryPromotionRequest | null | undefined) {
  const command = commandAnswer(consent, ctx);
  if (command === "refuse") return blockUnapprovedCall(ctx, COMMAND_SECRET_REFUSAL(ctx.tc.name), COMMAND_SECRET_RECOVERY);
  if (command !== "run") return null;
  ctx.approvedInCommand = true;
  if (promotion) stampApprovedMemoryPromotion(ctx.args, promotion, commandGrantId());
  return CONTINUE;
}

function buildDenialResult(toolName: string, reason: ApprovalDenyReason | undefined): ToolResult {
  switch (reason) {
    case "refused-in-command":
      return {
        content: COMMAND_SECRET_REFUSAL(toolName),
        isError: true,
        status: "blocked",
        metadata: { layer: "approval", userHint: USER_HINTS.policy, recovery: COMMAND_SECRET_RECOVERY },
      };
    case "declined":
      // A human said no to THIS call — `declined`, not `blocked`. The tool
      // works and policy doesn't forbid it forever.
      return {
        content: `DECLINED by user: ${toolName}. Do not immediately retry the same call — adjust your approach or ask the user. If the user then tells you to proceed, you may request approval again.`,
        isError: true,
        status: "declined",
        metadata: { layer: "approval", userHint: USER_HINTS.declined },
      };
    case "timeout":
      return {
        content: `Approval request timed out for ${toolName} — nobody answered. Do not assume consent; proceed with other work or ask the user.`,
        isError: true,
        status: "blocked",
        metadata: {
          layer: "approval", userHint: USER_HINTS.approvalTimeout,
          recovery: "Nobody answered. Continue with other work, and ask the user in your reply whether to proceed with this.",
        },
      };
    case "superseded":
      return {
        content: `Approval request for ${toolName} was dismissed because the user replied in chat instead of clicking. Re-read their latest message; if they said to proceed, you may request approval again.`,
        isError: true,
        status: "blocked",
        metadata: {
          layer: "approval", userHint: USER_HINTS.approvalSuperseded,
          recovery: "Read the user's latest message: if they said to proceed, request approval again; otherwise do what they asked instead.",
        },
      };
    default:
      return {
        content: `Approval for ${toolName} was not granted — no explicit user decision was recorded. Do not assume consent; adjust your approach or ask the user.`,
        isError: true,
        status: "blocked",
        metadata: {
          layer: "approval", userHint: USER_HINTS.approvalTimeout,
          recovery: "Ask the user whether to proceed with this, and continue with other work meanwhile.",
        },
      };
  }
}
