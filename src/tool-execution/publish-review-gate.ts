/**
 * The pre-publish review gate. Before a tool call that PUBLISHES — a git push,
 * a deploy, a package publish, a release (publish-operation.ts) — is decided
 * by the approval phase, a fresh-context model reviews exactly what it would
 * ship (publish-review/change-set.ts → canonical-loop/publish-review-submit.ts)
 * and the verdict drives what happens next:
 *
 *   RED       blocked. First it goes back to the agent: the findings are the
 *             tool result and it fixes, commits and publishes again, for up to
 *             RED_FIX_ROUNDS rounds per request (redFixRound). A RED after the
 *             last round, or the same change published again unfixed, goes to
 *             the user: in an interactive run a card with the findings and a
 *             "Push anyway" override (alwaysAsk, registered in
 *             approval-overrides.ts); approving runs the original call and
 *             records the override in the audit trail. Unattended: no override.
 *             A publish the user approved from the inbox goes back there with
 *             the findings, whichever run parked it (overrideFromInbox).
 *             A RED whose red findings are all in files outside the folder a
 *             deploy runs in is not sent back: those files may be no part of it,
 *             so the agent is not set to change them, and the user's card says so
 *             (publish-outside-findings.ts; the owner, 2027-01-01).
 *   FAILED / UNKNOWN, or AMBER / GREEN with another publish in the call
 *             that could not be reviewed
 *             nothing (or not all of it) was reviewed. A deploy, package
 *             publish or release does not ship unreviewed in ANY profile
 *             without the user's explicit yes (the owner's rule, 2026-09-28):
 *             the same always-ask card, worded "Deploy unreviewed", audited the
 *             same way; unattended: blocked. A call that only pushes to git
 *             goes on to the profile's row like a reviewed one, and the model
 *             reads that it went out unreviewed: pushing is routine work (the
 *             owner, 2026-10-26; needsUserYes in publish-review-text.ts).
 *   AMBER / GREEN covering every publish in the call, EMPTY
 *             the profile's "publish" row decides (requireApprovalPhase); a
 *             card, if one is raised, carries the review, and the tool result
 *             carries it either way.
 *
 * Verdicts are cached per (session, change-set fingerprint): a retry of the
 * same push, or the same push after an override, reuses the verdict; any
 * change to what would ship is a new fingerprint and a new review. One review
 * runs at a time per (session, fingerprint) — concurrent identical publishes
 * share it. After a restart the op store supplies earlier verdicts.
 *
 * The wait is the user's time, not the tool's: it is banked with
 * beginApprovalWait, so a publish dispatched inside another tool's execute
 * (whose runner timeout would otherwise count it) is not timed out by the
 * review. Progress goes out as tool_progress on the publish call.
 */
import { USER_HINTS, type ToolResult } from "../types.js";
import { getApprovalManager } from "../approval-manager.js";
import { beginApprovalWait } from "../approval-wait.js";
import { getSharedAuditTrail } from "../threat/audit-trail.js";
import { getLaxDir } from "../lax-data-dir.js";
import type { PublishOperation } from "../publish-operation.js";
import { changeSetIsEmpty, type ChangeSet } from "../publish-review/change-set-types.js";
import type { PublishReview, PublishReviewRequest, PublishReviewRun } from "../canonical-loop/public/publish-review.js";
import type { ToolCallContext } from "./context.js";
import { amberHoldText, needsUserYes, redFixText, reviewCardContext, reviewNoteForModel, reviewPreview, stopText, type StopReason } from "./publish-review-text.js";
import { statusOf, withNote } from "../tools/result-helpers.js";
import { fromInbox, parkOrRefuse, takeOwnerYes } from "./deferred-call.js";
import { yesCovers } from "./owner-yes.js";
import { withKeyFindings } from "./publish-key-findings.js";
import { toFixFirst, withOutsideMarked } from "./publish-outside-findings.js";
import { inboxPublishFollowUps } from "../inbox/publish-follow-ups.js";
import { withoutHidden } from "../hidden-on-cards.js";
import { createLogger } from "../logger.js";

const logger = createLogger("tool-execution.publish-review-gate");

export type PublishGateOutcome =
  | { kind: "block"; result: ToolResult }
  | { kind: "proceed"; review: PublishReview; overridden: boolean };

interface GateDeps {
  computeChangeSet: (ops: PublishOperation[]) => Promise<ChangeSet>;
  runReview: (req: PublishReviewRequest) => Promise<PublishReviewRun>;
  recall: (sessionId: string) => Array<{ fingerprint: string; opId: string; parsed: Extract<PublishReviewRun["parsed"], { ok: true }> }>;
  summarize: (cs: ChangeSet) => string;
}

async function realDeps(): Promise<GateDeps> {
  const [{ computeChangeSet }, review] = await Promise.all([
    import("../publish-review/change-set.js"),
    import("../canonical-loop/public/publish-review.js"),
  ]);
  return { computeChangeSet, runReview: review.runPublishReview, recall: review.recallPublishReviews, summarize: review.summarizeChangeSet };
}

let depsOverride: Partial<GateDeps> | null = null;

/** How often a waiting publish reports that its review is still running. */
export const PROGRESS_INTERVAL_MS = 20_000;

/** sessionId → fingerprint → verdict (RED / AMBER / GREEN only). */
const VERDICTS = new Map<string, Map<string, PublishReview>>();
/** `${sessionId}::${fingerprint}` → the review in flight. */
const IN_FLIGHT = new Map<string, Promise<PublishReview>>();

function cached(sessionId: string, fingerprint: string, deps: GateDeps): PublishReview | undefined {
  let bucket = VERDICTS.get(sessionId);
  if (!bucket) { bucket = new Map(); VERDICTS.set(sessionId, bucket); }
  for (const r of deps.recall(sessionId)) {
    if (!bucket.has(r.fingerprint)) {
      bucket.set(r.fingerprint, { status: r.parsed.verdict, findings: r.parsed.findings, opId: r.opId, fingerprint: r.fingerprint, summary: "", unknown: [] });
    }
  }
  return bucket.get(fingerprint);
}

async function reviewFor(ctx: ToolCallContext, changeSet: ChangeSet, deps: GateDeps): Promise<PublishReview> {
  const sessionId = ctx.sessionId || "default";
  const summary = deps.summarize(changeSet);
  const unknown = changeSet.unknown.map(({ label, reason, unsafe, unrecognized }) => ({ label, reason, ...(unsafe ? { unsafe } : {}), ...(unrecognized ? { unrecognized } : {}) }));
  const repoRoot = changeSet.parts[0]?.repoRoot;
  const base = { fingerprint: changeSet.fingerprint, summary, unknown, ...(repoRoot ? { repoRoot } : {}) };
  if (changeSet.parts.length === 0) {
    return { ...base, status: "UNKNOWN", findings: [], reason: unknown.map((u) => u.reason).join("; ") };
  }
  if (changeSetIsEmpty(changeSet)) return { ...base, status: "EMPTY", findings: [] };

  const hit = cached(sessionId, changeSet.fingerprint, deps);
  if (hit) return { ...hit, ...base, cached: true };
  const key = `${sessionId}::${changeSet.fingerprint}`;
  const running = IN_FLIGHT.get(key);
  if (running) return running;

  const review = (async (): Promise<PublishReview> => {
    const run = await deps.runReview({ changeSet, sessionId, parentOpId: ctx.operationId, signal: ctx.signal });
    if (!run.parsed.ok) return { ...base, status: "FAILED", findings: [], reason: run.parsed.reason, ...(run.opId ? { opId: run.opId } : {}) };
    const verdict: PublishReview = { ...base, status: run.parsed.verdict, findings: run.parsed.findings, ...(run.opId ? { opId: run.opId } : {}) };
    VERDICTS.get(sessionId)?.set(changeSet.fingerprint, verdict);
    return verdict;
  })().finally(() => IN_FLIGHT.delete(key));
  IN_FLIGHT.set(key, review);
  return review;
}

function progress(ctx: ToolCallContext, message: string): void {
  try {
    ctx.onEvent?.({ type: "tool_progress", toolName: ctx.tc.name, toolCallId: ctx.tc.id, message });
  } catch { /* a dead emitter must not fail the gate */ }
}

/** Run the review for a publishing call and say what happens next. */
export async function publishReviewGate(ctx: ToolCallContext, ops: PublishOperation[]): Promise<PublishGateOutcome> {
  const complete = depsOverride?.computeChangeSet && depsOverride.runReview && depsOverride.recall && depsOverride.summarize;
  const deps: GateDeps = complete ? (depsOverride as GateDeps) : { ...(await realDeps()), ...depsOverride };
  // The command can hold a password the user pasted: nothing told of it here, the
  // change set handed to the reviewer included, shows that.
  const shown = <T>(value: T): T => withoutHidden(ctx.sessionId || "default", value);
  const op = shown(ops[0]);
  const endWait = beginApprovalWait();
  const startedAt = Date.now();
  const ticker = setInterval(() => {
    progress(ctx, `Pre-publish review still running (${Math.round((Date.now() - startedAt) / 1000)}s)…`);
  }, PROGRESS_INTERVAL_MS);
  ticker.unref?.();
  let review: PublishReview;
  try {
    progress(ctx, `Working out exactly what ${op.label} would ship…`);
    const whole = await deps.computeChangeSet(ops);
    const changeSet = shown(whole);
    if (changeSet.parts.length > 0) progress(ctx, `Fresh-context review of ${deps.summarize(changeSet)}…`);
    // Key-shaped text the change adds is a finding of its own, cached verdict
    // or fresh (publish-key-findings.ts).
    review = shown(withKeyFindings(withOutsideMarked(await reviewFor(ctx, changeSet, deps), whole), whole));
  } finally {
    clearInterval(ticker);
    endWait();
  }
  progress(ctx, `Pre-publish review: ${review.status}`);
  logger.info(`[publish-gate] ${ctx.tc.name} ${op.label} → ${review.status}${review.cached ? " (cached)" : ""} fp=${review.fingerprint.slice(0, 12)}`);
  if (ctx.signal?.aborted) {
    return { kind: "block", result: { content: `NOT RUN: the turn was stopped while ${op.label} was being reviewed.`, isError: true, status: "blocked", metadata: { layer: "approval", userHint: USER_HINTS.policy, recovery: "The user stopped the turn. Do not retry the publish; report what was left unpublished." } } };
  }
  // The two holds below hand the review to the agent that made the change. A
  // call run from the inbox has none: its run is over, and the owner answers.
  const answeredByOwner = fromInbox(ctx);
  const fixRound = answeredByOwner ? 0 : redFixRound(ctx, review);
  if (fixRound > 0) {
    return { kind: "block", result: { content: redFixText(op, review, fixRound, RED_FIX_ROUNDS), isError: true, status: "blocked", metadata: { layer: "approval", userHint: USER_HINTS.publishReview, recovery: "Fix the red findings, commit, and publish again: the fixed change gets a fresh review." } } };
  }
  if (!answeredByOwner && holdsForAmber(ctx, review)) {
    return { kind: "block", result: { content: amberHoldText(op, review), isError: true, status: "blocked", metadata: { layer: "approval", userHint: USER_HINTS.publishReview, recovery: "Fix the real amber findings, commit, and publish again once." } } };
  }
  if (!needsUserYes(review, ops)) return { kind: "proceed", review, overridden: false };
  return overrideOutcome(ctx, op, review);
}

/** Fix rounds a request gets on a RED review before the user decides. */
const RED_FIX_ROUNDS = 2;
/** Per request: the RED change sets already sent back to be fixed. */
const RED_SENT_BACK = new Map<string, Set<string>>();

/**
 * RED goes back to the agent that made the change before it reaches the user
 * (Peter, 2026-11-01): the findings are the tool result, the agent fixes,
 * commits and publishes again, and the fixed change set gets a fresh review.
 * Before, RED raised the "Push anyway" card at once and the agent sat blocked
 * on it, then was told to stop, never to fix. A request gets RED_FIX_ROUNDS
 * rounds; a RED after the last, or the same change set published again unfixed
 * (the agent disputes the finding), is the user's call on the card. Returns
 * this round's number, or 0 when the card decides. A dispatch with no request
 * id is never sent back: nothing would carry its rounds.
 */
function redFixRound(ctx: ToolCallContext, review: PublishReview): number {
  if (toFixFirst(review) !== "red" || !ctx.operationId) return 0;
  const sent = RED_SENT_BACK.get(ctx.operationId) ?? new Set<string>();
  if (sent.has(review.fingerprint) || sent.size >= RED_FIX_ROUNDS) return 0;
  if (!RED_SENT_BACK.has(ctx.operationId) && RED_SENT_BACK.size >= AMBER_HELD_CAP) RED_SENT_BACK.clear();
  sent.add(review.fingerprint);
  RED_SENT_BACK.set(ctx.operationId, sent);
  return sent.size;
}

/** Requests whose first AMBER publish was held. */
const AMBER_HELD = new Set<string>();
const AMBER_HELD_CAP = 1_000;

/**
 * AMBER holds the FIRST publish of a request, once. Before, AMBER only
 * annotated a publish that had already gone out: a template copy that wiped a
 * member's allergies shipped and was reported afterwards (2026-10-26). Held
 * every time, it is a treadmill — each fix gets a fresh review with fresh
 * findings, and four production pushes chased them in one evening
 * (2026-10-25). Once per request is one fix round: the next publish goes out,
 * reviewed, with its findings told to the user. No card either way — RED and
 * an unreviewable publish keep theirs. A dispatch with no request id is never
 * held: nothing would let its retry through.
 */
function holdsForAmber(ctx: ToolCallContext, review: PublishReview): boolean {
  if (toFixFirst(review) !== "amber" || !ctx.operationId || AMBER_HELD.has(ctx.operationId)) return false;
  if (AMBER_HELD.size >= AMBER_HELD_CAP) AMBER_HELD.clear();
  AMBER_HELD.add(ctx.operationId);
  return true;
}

function blocked(content: string, how: StopReason): PublishGateOutcome {
  const declined = how === "declined";
  return {
    kind: "block",
    result: {
      content,
      isError: true,
      status: declined ? "declined" : "blocked",
      metadata: {
        layer: "approval",
        userHint: declined ? USER_HINTS.declined : how === "unanswered" ? USER_HINTS.approvalTimeout : USER_HINTS.publishReview,
        recovery: declined
          ? "The user said no to publishing this. Do not push it another way; report what was left unpublished."
          : "Publishing this needs the user's yes after the review. Report what is ready to publish, so they can push it or approve it in a chat.",
      },
    },
  };
}

const OVERRIDE = [{ kind: "override" as const }];

// A RED verdict, or no verdict at all: only the user's explicit yes on THIS
// publish lets it run.
async function overrideOutcome(ctx: ToolCallContext, op: PublishOperation, review: PublishReview): Promise<PublishGateOutcome> {
  if (fromInbox(ctx)) return overrideFromInbox(ctx, op, review);
  if (ctx.callContext !== "local") return blocked(stopText(op, review, "unattended"), "unattended");
  if (!ctx.onEvent) return blocked(stopText(op, review, "no-channel"), "no-channel");
  const outcome = await getApprovalManager().requestApprovalDetailed({
    toolName: ctx.tc.name,
    toolCallId: ctx.tc.id,
    sessionId: ctx.sessionId || "default",
    context: reviewCardContext(op, review, ctx.approvalContext),
    args: ctx.args,
    preview: reviewPreview(op, review),
    // The owner's standing instruction: nothing ships over a red review
    // finding, or with no review at all, without their explicit, per-publish
    // override (see approval-overrides.ts). No profile and no remembered
    // grant waives it.
    alwaysAsk: true,
    opId: ctx.operationId,
    // Agent in Command never answers this one: it asks, as money does, so a
    // red finding or a deploy nobody reviewed waits for the owner's yes.
    asks: OVERRIDE,
    action: ctx.approvalAction,
    callContext: ctx.callContext,
    emit: ctx.onEvent,
  });
  if (!outcome.approved) {
    const how: StopReason = outcome.reason === "declined" ? "declined" : "unanswered";
    return blocked(stopText(op, review, how), how);
  }
  recordOverride(ctx, op, review, outcome.grantId);
  return { kind: "proceed", review, overridden: true };
}

/** A publish the user approved from the inbox, whose review stops it now:
 *  the question goes back there with the review in it, and only a yes to that
 *  review lets it run. */
function overrideFromInbox(ctx: ToolCallContext, op: PublishOperation, review: PublishReview): PublishGateOutcome {
  const which = `Review ${review.fingerprint.slice(0, 16)}`;
  const given = takeOwnerYes(ctx);
  if (yesCovers(given, OVERRIDE, ctx.tc.id) && getApprovalManager().callGrants.shownFor(ctx.tc.id).includes(which)) {
    recordOverride(ctx, op, review, given.id);
    return { kind: "proceed", review, overridden: true };
  }
  const stopped = blocked(stopText(op, review, "no-channel"), "no-channel");
  const red = review.findings.filter((f) => f.severity === "red").map((f) => `${f.location}: ${f.problem}`);
  const found = red.length > 0 ? ` found ${red.length === 1 ? "a problem" : `${red.length} problems`}: ${red.join("; ")}.` : ":";
  return stopped.kind !== "block" ? stopped : { kind: "block", result: parkOrRefuse(ctx, stopped.result.content, stopped.result, [...(ctx.asks ?? []), ...OVERRIDE], { forOwner: `${which}${found} ${reviewCardContext(op, review, ctx.approvalContext)}` }) };
}

function recordOverride(ctx: ToolCallContext, op: PublishOperation, review: PublishReview, grantId?: string): void {
  const red = review.findings.filter((f) => f.severity === "red").map((f) => `${f.location}: ${f.problem}`);
  const unreviewed = review.unknown.map((u) => `${u.label}: ${u.reason}`).join("; ");
  const over = review.status === "RED"
    ? `over a RED pre-publish review${unreviewed ? `, with part of it not reviewed (${unreviewed})` : ""}`
    : review.status === "FAILED" || review.status === "UNKNOWN"
      ? `although the pre-publish review could not run (${review.status}: ${review.reason ?? (unreviewed || "no reason recorded")})`
      : `although part of it could not be reviewed (${unreviewed}; the rest was ${review.status})`;
  logger.warn(`[publish-gate] user approved ${op.label} ${over} (${review.fingerprint.slice(0, 12)})${red.length ? `: ${red.join("; ")}` : ""}`);
  try {
    getSharedAuditTrail(getLaxDir()).record({
      sessionId: ctx.sessionId || "default",
      event: "publish_review_overridden",
      toolName: ctx.tc.name,
      decision: "warn",
      reason: `User approved "${op.label}" ${over} (approval ${grantId ?? "?"}, review ${review.opId ?? "?"}, change set ${review.fingerprint.slice(0, 16)}).${review.status === "RED" ? ` Red findings: ${red.join("; ") || "(none listed)"}` : ""}`,
      role: "user",
      controlsApplied: ["PublishReview"],
    });
  } catch (e) {
    // The override itself stands — the user answered. The log line above
    // still carries it; say that the tamper-evident record did not land.
    logger.warn(`[publish-gate] audit record for the override failed: ${(e as Error).message}`);
  }
}

/** After a publish ran: put its review at the head of the result, where the
 *  model reads it and a size cap cannot cut it. On a publish that failed the
 *  failure's own first line stays ahead of it (result-helpers.ts withNote). */
export function attachPublishReviewNote(ctx: ToolCallContext): void {
  if (!ctx.publishReview || !ctx.result) return;
  ctx.result = withNote(ctx.result, reviewNoteForModel(ctx.publishReview));
}

/** After a publish ran: show the user what its review found, under the reply.
 *  The note above asks the model to tell them, and a model that pushed past an
 *  AMBER review never did (chat-mvfaq00w, 2026-10-21) — the findings must not
 *  depend on that. Shown even when a card asked first: the card closes once
 *  answered, and this stays as the record of what shipped. */
export function announcePublishReview(ctx: ToolCallContext): void {
  const review = ctx.publishReview;
  if (!review || review.findings.length === 0 || !ctx.result || statusOf(ctx.result) !== "ok" || !ctx.onEvent) return;
  if (review.status !== "RED" && review.status !== "AMBER" && review.status !== "GREEN") return;
  try {
    ctx.onEvent({
      type: "review_notice",
      toolCallId: ctx.tc.id,
      status: review.status,
      summary: review.summary,
      findings: review.findings.map(({ severity, location, problem, fix }) => ({ severity, location, problem, fix })),
    });
  } catch { /* a dead emitter must not fail the publish that already ran */ }
}

/** After a publish ran: the reviewer's red and amber findings it shipped with
 *  stay in the user's inbox until cleared, and chats in that repository are
 *  reminded of them (inbox/publish-follow-ups.ts). Unattended runs too: that
 *  is where a finding is most easily lost. Yellow is minor, a key-scan finding
 *  was the user's own call on the card, and one in a file outside the deploy's
 *  folder is no follow-up of it: the push that sends that file reviews it. */
export function rememberPublishFollowUps(ctx: ToolCallContext): void {
  const review = ctx.publishReview;
  if (!review?.repoRoot || !ctx.result || statusOf(ctx.result) !== "ok") return;
  const findings = review.findings.filter((f) => !f.fromKeyScan && !f.outside && (f.severity === "red" || f.severity === "amber"));
  inboxPublishFollowUps({ repoRoot: review.repoRoot, fingerprint: review.fingerprint, summary: review.summary, findings, ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}) });
}

/** Test-only: replace the change-set / review / recall seams. */
export function _setPublishGateDepsForTests(deps: Partial<GateDeps> | null): void {
  depsOverride = deps;
}

/** Test-only: forget cached verdicts and in-flight reviews. */
export function _resetPublishGateForTests(): void {
  VERDICTS.clear();
  IN_FLIGHT.clear();
  AMBER_HELD.clear();
  RED_SENT_BACK.clear();
}
