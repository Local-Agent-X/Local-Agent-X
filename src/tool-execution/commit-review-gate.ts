/**
 * The commit review. Before a chat's own `git commit` runs, on a model whose
 * profile asks for it, a fresh-context reviewer reads everything the commit
 * could contain, and what it finds decides what happens next:
 *
 *   red or amber findings   the commit is held once: the findings are the tool
 *                           result, the chat fixes what is real and commits
 *                           again. That next commit runs.
 *   nothing above yellow    the commit runs, and the review is a note on its
 *                           result.
 *   no usable verdict       the commit runs. A commit stays on this machine
 *                           and can be undone, so a review that could not run
 *                           never holds one; the publish review still reads
 *                           the change before it ships (publish-review-gate.ts).
 *
 * Why it exists: a chat on a model on this machine committed a security policy
 * its build and tests never read (2026-12-22). It was told when to start a
 * review of its own, quoted that guidance back word for word, and committed
 * without one in every replay. A strong model asks for a second read when its
 * check did not run the change; a model that does not is given the read.
 *
 * Which models: the `commitReview` guard (model-tiers.ts harnessGuardOn): on
 * below the strong tier unless a model's profile records otherwise, off on the
 * strong tier, where it would only cost the wait.
 *
 * Whose commits: the chat's own turn (`local`). A worker or a build commits
 * under its own review (agents/worker-kinds.ts), and a scheduled run has
 * nobody waiting on the findings. Nor has a commit the user approved from the
 * inbox: the chat's turn is over, and holding it would only lose it.
 *
 * One review per request. A second review of the fixed commit would find new
 * things to hold it on, and each round is minutes on a local model: the
 * publish review's treadmill (holdsForAmber there) is the precedent.
 *
 * Same reviewer as a publish: the change set (publish-review/change-set.ts),
 * the brief, the read-only belt and the strict verdict are that review's own.
 */
import { USER_HINTS } from "../types.js";
import { beginApprovalWait } from "../approval-wait.js";
import { harnessGuardOn } from "../model-tiers.js";
import { readOp } from "../ops/op-store.js";
import { commitOperations, publishOperations, type CommitOperation } from "../publish-operation.js";
import { changeSetIsEmpty, type ChangeSet } from "../publish-review/change-set-types.js";
import type { PublishReview, PublishReviewRequest, PublishReviewRun } from "../canonical-loop/public/publish-review.js";
import { blocked, statusOf, withNote } from "../tools/result-helpers.js";
import { CONTINUE, terminate, type PhaseOutcome, type ToolCallContext } from "./context.js";
import { commitHoldText, commitReviewNote } from "./publish-review-text.js";
import { PROGRESS_INTERVAL_MS } from "./publish-review-gate.js";
import { fromInbox } from "./deferred-call.js";
import { createLogger } from "../logger.js";

const logger = createLogger("tool-execution.commit-review-gate");

/** Where the gate reads the change, the reviewer and the turn's model; tests give their own. */
export interface CommitReviewDeps {
  computeChangeSet: (ops: readonly CommitOperation[]) => Promise<ChangeSet>;
  runReview: (req: PublishReviewRequest) => Promise<PublishReviewRun>;
  summarize: (cs: ChangeSet) => string;
  /** The model the request making this call runs on. */
  modelOf: (operationId: string) => string | undefined;
}

const modelOfOp: CommitReviewDeps["modelOf"] = (operationId) => readOp(operationId)?.model;

async function realDeps(): Promise<CommitReviewDeps> {
  const [{ computeCommitChangeSet }, review] = await Promise.all([
    import("../publish-review/change-set.js"),
    import("../canonical-loop/public/publish-review.js"),
  ]);
  return {
    computeChangeSet: computeCommitChangeSet,
    runReview: review.runPublishReview,
    summarize: review.summarizeChangeSet,
    modelOf: modelOfOp,
  };
}

/** Requests whose commit has had its review. */
const REVIEWED = new Set<string>();
const REVIEWED_CAP = 1_000;

function progress(ctx: ToolCallContext, message: string): void {
  try {
    ctx.onEvent?.({ type: "tool_progress", toolName: ctx.tc.name, toolCallId: ctx.tc.id, message });
  } catch { /* a dead emitter must not fail the gate */ }
}

/** The commits this call makes that get a review: the chat's own, once per
 *  request, on a model whose guard is on. A call that also publishes is the
 *  publish review's, which reads the commit with it. */
function commitsToReview(ctx: ToolCallContext, modelOf: CommitReviewDeps["modelOf"]): CommitOperation[] {
  if (ctx.callContext !== "local" || fromInbox(ctx) || !ctx.operationId || REVIEWED.has(ctx.operationId)) return [];
  const commits = commitOperations(ctx.tc.name, ctx.args);
  if (commits.length === 0 || publishOperations(ctx.tc.name, ctx.args).length > 0) return [];
  const model = modelOf(ctx.operationId);
  // A request with no model on record is not taken for a guarded one.
  return model && harnessGuardOn(model, "commitReview") ? commits : [];
}

async function reviewOf(ctx: ToolCallContext, commits: CommitOperation[], deps: CommitReviewDeps): Promise<PublishReview | null> {
  const endWait = beginApprovalWait();
  const startedAt = Date.now();
  const ticker = setInterval(() => {
    progress(ctx, `Commit review still running (${Math.round((Date.now() - startedAt) / 1000)}s)…`);
  }, PROGRESS_INTERVAL_MS);
  ticker.unref?.();
  try {
    const changeSet = await deps.computeChangeSet(commits);
    if (changeSet.parts.length === 0 || changeSetIsEmpty(changeSet)) return null;
    if (REVIEWED.size >= REVIEWED_CAP) REVIEWED.clear();
    REVIEWED.add(ctx.operationId as string);
    const summary = deps.summarize(changeSet);
    progress(ctx, `A reviewer is reading this commit before it is made (${summary})…`);
    const run = await deps.runReview({ changeSet, sessionId: ctx.sessionId || "default", parentOpId: ctx.operationId, signal: ctx.signal });
    if (!run.parsed.ok) {
      logger.info(`[commit-review] ${ctx.tc.name}: no verdict (${run.parsed.reason}); the commit runs unreviewed`);
      return null;
    }
    return { status: run.parsed.verdict, findings: run.parsed.findings, fingerprint: changeSet.fingerprint, summary, unknown: [], ...(run.opId ? { opId: run.opId } : {}) };
  } finally {
    clearInterval(ticker);
    endWait();
  }
}

/** Review a guarded model's commit before it runs, and hold it once on what the review finds. */
export async function commitReviewPhase(ctx: ToolCallContext, given: Partial<CommitReviewDeps> = {}): Promise<PhaseOutcome> {
  const commits = commitsToReview(ctx, given.modelOf ?? modelOfOp);
  if (commits.length === 0) return CONTINUE;
  const complete = given.computeChangeSet && given.runReview && given.summarize && given.modelOf;
  const deps: CommitReviewDeps = complete ? (given as CommitReviewDeps) : { ...(await realDeps()), ...given };
  const review = await reviewOf(ctx, commits, deps);
  if (ctx.signal?.aborted) {
    const stopped = blocked("NOT RUN: the turn was stopped while this commit was being reviewed.", {
      layer: "approval", userHint: USER_HINTS.policy, recovery: "The user stopped the turn. Do not retry the commit; report what was left uncommitted.",
    });
    return terminate(ctx, { rendered: "model", result: stopped, allowed: false });
  }
  if (!review) return CONTINUE;
  logger.info(`[commit-review] ${ctx.tc.name} → ${review.status}, ${review.findings.length} finding(s) fp=${review.fingerprint.slice(0, 12)}`);
  if (!review.findings.some((f) => f.severity === "red" || f.severity === "amber")) {
    ctx.commitReviewNote = commitReviewNote(review);
    return CONTINUE;
  }
  const held = blocked(commitHoldText(review), {
    layer: "approval", userHint: USER_HINTS.commitReview,
    recovery: "Fix the findings that are real, then commit again: that commit runs without another review.",
  });
  return terminate(ctx, { rendered: "model", result: held, allowed: false });
}

/** After a reviewed commit ran: put its review at the head of the result. */
export function attachCommitReviewNote(ctx: ToolCallContext): void {
  if (!ctx.commitReviewNote || !ctx.result || statusOf(ctx.result) !== "ok") return;
  ctx.result = withNote(ctx.result, ctx.commitReviewNote);
}

/** Test-only: forget which requests were reviewed. */
export function _resetCommitReviewForTests(): void {
  REVIEWED.clear();
}
