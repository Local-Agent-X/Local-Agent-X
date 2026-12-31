/**
 * Open-steps completion gate — when the model declared a multi-step plan via
 * the task tools and tries to end a turn with steps still pending/in_progress,
 * force one more turn pointed at the remaining work.
 *
 * This is the model-agnostic equalizer: strong models finish a declared plan on
 * their own; weaker ones (the early-stop case this guards) hand over a partial
 * and wait to be told "continue". The signal is OBJECTIVE — open tasks the model
 * itself created — which is what lets this run on INTERACTIVE turns too, unlike
 * the worker-only premature-completion gate (whose tool-less/no-commit signal
 * isn't safe for chat). A normal chat answer with no task list never trips it.
 *
 * Inert by design when no tasks exist, so it only bites on work the model
 * explicitly broke into steps. Two places ask for that list: the system
 * prompt's "Lay out multi-step work as a step list" and the beforeTurn seed
 * below (agent/background lanes, models below the strong tier). Capable models
 * open one unprompted. So the gate must earn its extra turn from what the op
 * COMMITTED, never from the task_* calls that opened the steps: crediting
 * those makes the gate cite itself.
 */
import { producesWork, type CanonicalMiddleware, type CanonicalLoopContext, type CanonicalMiddlewareResult } from "./types.js";
import type { Op } from "../../ops/types.js";
import { getSessionForOp } from "../../ops/session-bridge.js";
import { delegatedRuntimeSessionOf } from "../delegated-session-lineage.js";
import {
  claimFailedStepsPush, FAILED_STEPS_ADVICE, failedStepsMarkedSince, getOpenTasksForSession, markOpenSetPushed, openSetAlreadyPushed,
} from "../../tools/task-tools.js";
import { readOpTurns } from "../store.js";
import { getMiddlewareState } from "./state.js";
import { hasCapability, offersMove } from "../../tool-registry.js";
import { capabilityForbiddenForOp, opForbidsCapability, planModeForbidsCapability } from "../instruction-ledger/index.js";
import { isLedgerTool, opCommittedSubstantiveWork } from "../../committing-tool-check.js";
import { opSourceCheckedSinceLastEdit } from "./verify-gate.js";
import { classifyModel, harnessGuardOn } from "../../model-tiers.js";
import { chatHasRunningWorkers } from "../../agency/running-workers.js";

/**
 * The session whose step list an op works: the one its own task tools write
 * under. That is the session the op is bound to, except for a delegated
 * worker, whose tools run under its own session while the op stays bound to
 * the chat that submitted it. Read through the binding alone, a worker was
 * shown the chat's plan as its own and told to finish the chat's "Test the
 * Galaxy workflows", a step it had no entry for (2026-11-26).
 */
export function stepListSessionOf(op: Pick<Op, "id" | "runtimeDescriptor">): string | undefined {
  return delegatedRuntimeSessionOf(op) ?? getSessionForOp(op.id);
}

export const openStepsMiddleware: CanonicalMiddleware = {
  name: "open-steps",

  // Both hooks push plan-and-KEEP-WORKING — never against an explicit user
  // prohibition on changing the workspace ("read-only", "don't edit anything").
  // Fail-open: an op with no ledger entry is never suppressed.
  when: (ctx) => producesWork(ctx) && !capabilityForbiddenForOp(ctx.op, "workspace-write"),

  /**
   * Turn-0 plan seed. Worker runs are unattended, so a model that skips
   * planning gives up silently with nobody watching — seed the instruction
   * in-conversation, where weak models actually comply, instead of relying
   * on the system-prompt directive they ignore. Conditional phrasing keeps
   * single-action ops from manufacturing one-step task lists. The build lane
   * is excluded: auto-build has its own phase plan, and a second
   * planning directive there would fork the source of truth.
   *
   * Off for a model whose profile switches `stepListSeed` off, and by default
   * on the strong tier (model-tiers.ts harnessGuardOn): those plan unprompted,
   * and the push only cost turns. Across 2026-11-20..12-20 it fired on 1,207
   * worker ops; Codex then spent 2,897 of 10,778 turns (27%, 133M prompt
   * tokens) on step-list calls alone, Claude 0.8%
   * (docs/proposals/harness-unhobbling-audit.md). The end-of-turn check below
   * still holds every model to a list it opened.
   */
  beforeTurn(ctx) {
    if (ctx.turnIdx !== 0) return { kind: "continue" };
    if (ctx.op.lane !== "agent" && ctx.op.lane !== "background") return { kind: "continue" };
    if (!ctx.toolNames.has("update_plan")) return { kind: "continue" };
    if (!harnessGuardOn(ctx.model, "stepListSeed")) return { kind: "continue" };
    const sessionId = stepListSessionOf(ctx.op);
    if (!sessionId || getOpenTasksForSession(sessionId).length > 0) return { kind: "continue" };
    return {
      kind: "nudge",
      next: "carry-on",
      reason: "open-steps-seed",
      message:
        "Before you start: if this task involves multiple distinct steps, lay them out " +
        "with update_plan (the whole list in one call). Tick a step off in the same response " +
        "as your next tool call, never in a response of its own, and do not finish while any " +
        "step is still open. If it's a single action, skip the list and just do it.",
    };
  },

  afterModelCall(ctx) {
    // Only when the turn is about to end: an answer with no tool calls. A turn
    // that requested tools is still working — nothing to gate yet.
    if (ctx.toolCalls.length > 0) return { kind: "continue" };
    if (ctx.assistantContent.trim().length === 0) return { kind: "continue" };

    const sessionId = stepListSessionOf(ctx.op);
    if (!sessionId) return { kind: "continue" };

    const open = getOpenTasksForSession(sessionId);
    const failed = open.length === 0 ? failedStepsMarkedSince(sessionId, ctx.op.startedAt ?? ctx.op.createdAt) : [];
    if (open.length === 0 && failed.length === 0) return interactiveBuildPlanSeed(ctx);
    // Steps an EARLIER request left open are not this one's to finish. They may
    // have been handed off (to a code session, to later); pushing them here
    // turned an unrelated request into "continue with the week grid now"
    // (2026-10-26). Same rule as the partial below (opTouchedTaskLedger): only
    // an op that worked the list is held to it.
    if (![...ctx.toolsCalledThisOp].some(isLedgerTool)) return { kind: "continue" };
    // The question THIS gate asks: "did the op do work on the USER'S request?"
    // — the completion-gate question, so the task_* calls that opened these
    // very steps are not an answer (that reasoning is circular) and a `pdf read`
    // is not work. NOT the same question as mid-turn-stale's
    // ctx.committingToolsThisOp check ("any side effect on record I'd be
    // aborting on top of?", where planning counts). Do not unify the two.
    // Read from ctx, never readOpTurns: host.ts already walked these rows.
    if (ctx.substantiveCommittingToolsThisOp.size === 0) return { kind: "continue" };
    // Waiting on workers it spawned is not stopping early: the steps open are
    // theirs to finish, and the last one's end wakes this chat with the open
    // steps named (ops/op-report-wake.ts). Pushed here, a chat with four
    // workers running spent a turn explaining that neither step could move
    // yet (2026-12-11).
    //
    // A worker still running is not that wait when the op started one and then
    // went on to land work of its own: it is on a track of its own beside the
    // worker's, and the steps it is leaving open may be its own. Live
    // 2026-12-30: a chat handed the page redesign to a worker, kept on with
    // the artwork and the screenshot itself, and ended with all three steps
    // open and five minutes of that worker's run still to go. An op that
    // started no worker (one woken by a report, reviewing one branch while the
    // others run) is still read as waiting.
    const workersRunning = chatHasRunningWorkers(sessionId);
    if (workersRunning && !ctx.ownCommitsSinceHandOff) return { kind: "continue" };

    if (open.length > 0 && openSetAlreadyPushed(sessionId, open)) return { kind: "continue" };
    // Push again only after NEW work. A model that answered the last push by
    // ticking a step off and asking the user the same question again has
    // made bookkeeping, not progress, and is waiting on them; pushing it
    // again only made it repeat the question (a friend's chat showed it
    // four times, 2026-10-05). After real work since the push, it pushes again.
    const pushed = getMiddlewareState<{ atWorkCount: number }>(ctx.op.id, "open-steps-pushed", () => ({ atWorkCount: -1 }));
    if (pushed.atWorkCount === ctx.substantiveCommitCountThisOp) return { kind: "continue" };
    if (failed.length > 0 && !claimFailedStepsPush(ctx.op.id)) return { kind: "continue" };
    pushed.atWorkCount = ctx.substantiveCommitCountThisOp;
    if (failed.length > 0) return failedStepsNudge(failed);
    markOpenSetPushed(sessionId, open);

    const list = open.map((t, i) => `${i + 1}. ${t.description}`).join("\n");
    const message =
      `You're ending this turn with ${open.length} step${open.length === 1 ? "" : "s"} ` +
      `still open on your task list:\n\n${list}\n\n` +
      "Continue with the next incomplete step now — don't stop until every step is " +
      "done. If the user's own words rule out any of these steps, don't do those: quote those words and list the steps as not done. " +
      `${ctx.toolNames.has("update_plan") ? "If a step is already finished, mark it complete with update_plan. " : ""}If you ` +
      "are genuinely blocked on one, state the specific blocker instead of stopping silently. " +
      (workersRunning ? "A worker you started is still running and will report to you: leave a step that needs its result, and do the ones that do not. " : "") +
      "If you are waiting on the user's answer, do not repeat your question (it is already on their " +
      "screen): finish every step that does not depend on it, then stop. A step you told the user " +
      "you would leave to them is theirs: do not do it.";

    return { kind: "nudge", next: "either", message, reason: "open-steps" };
  },
};

/** The push for a turn that ends in prose with nothing open but steps this
 *  request marked failed: once per request, shared with wrap_up's refusal. */
function failedStepsNudge(failed: readonly { description: string }[]): CanonicalMiddlewareResult {
  const list = failed.map((t, i) => `${i + 1}. ${t.description}`).join("\n");
  const message =
    `You're ending this turn with ${failed.length === 1 ? "this step" : "these steps"} of your plan marked failed:\n\n${list}\n\n` +
    `${FAILED_STEPS_ADVICE} If the user's own words rule a step out, don't do it: quote those words. ` +
    "If you are waiting on the user's answer, do not repeat your question.";
  return { kind: "nudge", next: "either", message, reason: "failed-steps" };
}

interface SeedFlag { fired: boolean }

/**
 * Reactive plan-seed for INTERACTIVE coding turns. The beforeTurn seed above
 * only fires on unattended lanes, so an interactive "build me X" gets no plan:
 * a weaker model writes a few files, says "here you go", and stops — the exact
 * early-stop this whole gate exists to prevent, on the one lane it was excluded
 * from. When such a turn ends after actually WRITING files (the objective build
 * signal — a pure chat answer or a one-line reply commits nothing, so it can't
 * trip this) with no plan on record, push ONE plan-and-verify nudge. Once a plan
 * exists, the afterModelCall keep-going nudge above drives the remaining steps
 * and the verify gates check the output — the same machinery the unattended
 * lanes already get, reached from the interactive side. Fire-once per op; the
 * per-op turn cap bounds the rest.
 *
 * Deliberately gentler than earnedDoneNudge, which is excluded from interactive
 * on purpose ("never loop a turn out from under the user"): this is a single
 * push the model can satisfy by confirming — with evidence — that it's done.
 */
function interactiveBuildPlanSeed(ctx: CanonicalLoopContext): CanonicalMiddlewareResult {
  if (ctx.op.lane !== "interactive") return { kind: "continue" };
  // A frontier model does not stop early this way, so on it the push only
  // costs a round trip: across Oct 2026 it fired 12 times in real chats and 4
  // times in 8 eval tasks on opus-5-5 and gpt-6.1-sol, every time after a
  // finished, checked answer, and the model repeated its report or re-ran a
  // check. It stays for the medium and weak tiers it was built for.
  if (classifyModel(ctx.model) === "strong") return { kind: "continue" };
  if (!ctx.toolNames.has("update_plan")) return { kind: "continue" };
  // The RAW name-only tally, used ONLY as a "can this tool write files" lookup — the one
  // question all three committing tallies answer identically (see types.ts).
  // Never read it as "the op committed something": it is blind to browser /
  // pdf / http_request, which is why mid-turn-stale stopped reading it.
  const wroteFiles = [...ctx.committingToolsThisOp].some((t) => hasCapability(t, "workspace-write"));
  if (!wroteFiles) return { kind: "continue" };
  // A plan that was laid out and finished is a plan on record: no open steps
  // is how a completed list looks too. Told "no plan on record" after three
  // created-and-completed tasks, a model repeated its whole report (2026-10-21).
  if ([...ctx.toolsCalledThisOp].some(isLedgerTool)) return { kind: "continue" };
  // An offer to carry the work on in Code mode puts the next step in the
  // user's hands, and the brief the offer needs is a file write. Live
  // 2026-12-22: the push fired after the offer, the model answered "the brief
  // alone isn't a fix" and did the whole repository fix in the chat the user
  // had just agreed to leave.
  if ([...ctx.toolsCalledThisOp].some(offersMove)) return { kind: "continue" };
  // The push asks for a plan or proof it runs. A check that passed after the
  // last edit is that proof, so the push would only cost a full round trip:
  // it fired on every exercise of the 2026-10-24 Aider run after the model had
  // run its solution, and the model answered by repeating its report.
  if (opSourceCheckedSinceLastEdit(ctx.op.id)) return { kind: "continue" };

  const flag = getMiddlewareState<SeedFlag>(ctx.op.id, "interactive-build-seed", () => ({ fired: false }));
  if (flag.fired) return { kind: "continue" };
  flag.fired = true;

  const message =
    "You've written or edited files toward this request but are ending the turn with no plan on record. " +
    "If a complete version of what was asked still needs work — remaining features, wiring, edge cases, or a " +
    `check that it actually runs — lay out the remaining steps with update_plan, work through ` +
    "them, and verify the result (build it / run it / open it) before you finish; don't stop while a step is open. " +
    "If the work is genuinely complete and you've confirmed it runs, say so and how you verified it. If it was a " +
    "single trivial change, just confirm it's done.";
  return { kind: "nudge", next: "either", message, reason: "interactive-build-seed" };
}

/** True when THIS op successfully called a task_* tool — the precondition both
 *  the loud-partial warning and the earned-done gate share before they nag
 *  about open steps (so a later op that never touched the list isn't blamed for
 *  steps an earlier one left open).
 *
 *  The predicate is the shared isLedgerTool, not a local `startsWith("task_")`.
 *  Safe direction: committing-tool-check.ts is a leaf (tool-registry.ts +
 *  plugin-system/tool-metadata.ts only, no stores) and this module ALREADY
 *  imports opCommittedSubstantiveWork from it, so the edge is pre-existing and
 *  nothing new is pulled in behind it. */
function opTouchedTaskLedger(opId: string): boolean {
  return readOpTurns(opId).some((turn) =>
    (turn.toolCallSummary ?? []).some((s) => s.resultStatus === "ok" && isLedgerTool(s.tool)),
  );
}

/**
 * Does this op end with steps still open on the task list it worked? A turn
 * that is genuinely terminating this way (the nudge above was spent) is a
 * PARTIAL, and decide-outcome records it so; nothing about it is shown. The
 * line it used to append ("⚠️ Not finished yet, 4 planned steps left: …") was
 * harness bookkeeping in front of the user, beside a reply that had already
 * said what was left (owner's call, 2026-10-26).
 *
 * False unless THIS op successfully called a task tool — a later chat turn
 * that never touched the list ("thanks!") is not a partial of steps an earlier
 * op left open.
 */
export function endsWithOpenSteps(op: Pick<Op, "id" | "runtimeDescriptor">): boolean {
  // Called from decide-outcome, not through the phase — so the `when` predicate
  // above doesn't cover it. Same suppression: an op the user forbade from doing
  // the work is not a partial for leaving it undone.
  if (opForbidsCapability(op.id, "workspace-write")) return false;
  const sessionId = stepListSessionOf(op);
  if (!sessionId) return false;
  if (planModeForbidsCapability(sessionId, "workspace-write")) return false;
  if (getOpenTasksForSession(sessionId).length === 0) return false;
  return opTouchedTaskLedger(op.id);
}

/**
 * Earned-"done" gate for UNATTENDED lanes (worker / background / build — never
 * interactive chat). When such an op declares it's done but its own task list
 * still has open steps, force exactly ONE more turn pointed at "finish or
 * justify stopping". The afterModelCall nudge above fires at most once per open
 * SET and is shared with interactive turns; this is the stricter terminal-time
 * gate that converts a soft "done" into a hard one-shot retry for runs nobody is
 * watching — the cross-model lever, since weaker models hand over partials and
 * wait to be told "continue" that never comes in an unattended run.
 *
 * Returns the nudge to inject (and records the fire), or null when the gate must
 * not bite: interactive lane, already fired once for this op, no open steps, or
 * this op never worked the task list (mirrors endsWithOpenSteps so a
 * later op isn't force-looped over steps an earlier one left open). Bounded to
 * one fire per op; cleared on op terminal via clearEarnedDoneStateForOp.
 */
const earnedDoneFired = new Set<string>();

export function earnedDoneNudge(op: Op): string | null {
  // Called from decide-outcome, not through the phase — so the `when` predicate
  // above doesn't cover it. Same suppression as the hooks: never force another
  // work turn when the user forbade doing the work.
  if (capabilityForbiddenForOp(op, "workspace-write")) return null;
  if (op.lane === "interactive") return null;
  if (earnedDoneFired.has(op.id)) return null;
  const sessionId = stepListSessionOf(op);
  if (!sessionId) return null;
  const open = getOpenTasksForSession(sessionId);
  if (open.length === 0) return null;
  if (!opTouchedTaskLedger(op.id)) return null;
  // Same completion-gate question as the afterModelCall hook above, but this is
  // called from decide-outcome OUTSIDE the middleware phase — there is no ctx to
  // read the precomputed set from, so it walks op_turns itself. That is 2 walks
  // at op-terminal only (here + opTouchedTaskLedger), not the 4-per-turn the
  // hooks used to pay. Do not contort the ctx design to remove them.
  if (!opCommittedSubstantiveWork(readOpTurns(op.id))) return null;

  earnedDoneFired.add(op.id);
  const list = open.map((t, i) => `${i + 1}. ${t.description}`).join("\n");
  return (
    `You're ending this run with ${open.length} step${open.length === 1 ? "" : "s"} still open on ` +
    `your task list:\n\n${list}\n\n` +
    "This is an unattended run — no one will tell you to continue. Either finish the remaining " +
    "step(s) now (send update_plan with advance=true as you finish each), or, if you are genuinely blocked or a " +
    "step is no longer needed, state the specific reason before you stop. Do not stop silently."
  );
}

export function clearEarnedDoneStateForOp(opId: string): void {
  earnedDoneFired.delete(opId);
}

/** Test-only — drop the per-op earned-done fire record. */
export function _resetEarnedDoneState(): void {
  earnedDoneFired.clear();
}
