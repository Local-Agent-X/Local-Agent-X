/**
 * The six VERIFY gates of the completion chain — render-verify, build-verify,
 * spec-probe, spec-audit, regression-audit, design-verify.
 *
 * Pure extraction from decide-outcome-gates.ts, taking its piece the way
 * decide-outcome-run-gates.ts and empty-turn-termination.ts took theirs:
 * decide-outcome-gates.ts still owns the gate table and the ordering.
 *
 * THE SEAM: these are the gates that answer "does the WORK hold up?" by running
 * an EXTERNAL check against what the turn just produced — the live preview, the
 * project's own build, an executed acceptance probe, a fresh-context re-read of
 * the request, the screenshot judge's design score. The gates that stayed in
 * decide-outcome-gates.ts answer the other question, "is this turn OVER?", from
 * state already in hand (the final text, the open-steps list, the inject queue)
 * or finish the terminal. That is also why these five are contiguous and first:
 * they are exactly the awaiting gates the late-inject re-check exists to cover
 * (decide-outcome-run-gates.ts: "the async verify gates (render/build/spec/
 * design)").
 *
 * EVIDENCE: render-verify and build-verify report what the harness observed,
 * in their own words, and are made by `observedGate`, which checks that no
 * model was asked while they ran. The other five rest on a model's reading:
 * they are made by `inferredGate` and hand back only what the reader raised.
 * No gate here writes a note itself (decide-outcome-gate-evidence.ts carries
 * the rule).
 *
 * Nothing else here changed in the split: each gate has the same doc and the
 * same body that lived in decide-outcome-gates.ts. ORDER is
 * NOT declared here — COMPLETION_GATES in decide-outcome-gates.ts remains the
 * single ordering source.
 */
import { CONTINUE, gateSource, type CompletionGateContext, type Raised } from "./decide-outcome-gate-contract.js";
import { inferredGate, observedGate } from "./decide-outcome-gate-evidence.js";
import { recordGuardFire } from "./guard-fire.js";
import { appIdsTouchedByTurn, registerOpAppTouch, runRenderVerifyGate, turnTouchedAppFiles } from "./render-verify.js";
import { runBuildVerifyGate } from "./build-verify.js";
import { markSpecAudited } from "./spec-audit.js";
import { markRegressionAudited } from "./regression-audit.js";
import { dropFinishingChecks, finishingChecks, provenByFrontierModel } from "./finishing-checks.js";
import { runDesignVerifyGate } from "./design-verify.js";
import { dropScreenshot, readScreenshot } from "./screenshot-reading.js";
import { checkFiguresBeforeDone } from "../verification-trigger.js";
import { opEditedSourceUnverified, opEditedSourcePaths } from "../middlewares/verify-gate.js";
import { userAuthoredRequest } from "../../slash-commands.js";

/**
 * Render-verify gate (Tier 1.A). When the model says "done" on a turn that
 * wrote/edited files under workspace/apps/<id>/, give the preview iframe a
 * moment to report any uncaught errors / unhandled rejections / console.errors
 * that landed after the reload. If errors arrive within the window, suppress the
 * terminal, prepend a formatted error block as a synthetic user message on the
 * next turn, and let the same model fix what it just broke. Capped at
 * MAX_RETRIES so an unfixable bug can't infinite-loop.
 */
export const renderVerifyGate = observedGate(
  "render-verify",
  "page-errors",
  async ({ op, turnIdx, toolCalls }) => {
    if (!turnTouchedAppFiles(toolCalls)) return CONTINUE;
    // Let the phone-side ingress route this app's runtime errors to this op —
    // a phone-served page knows its appId, not a chat session id.
    for (const appId of appIdsTouchedByTurn(toolCalls)) registerOpAppTouch(op.id, appId);
    // The app changed, so a picture of how it looked before is not its picture.
    dropScreenshot(op.id);
    // appUrl lets the gate headlessly probe a build that no preview opened
    // (e.g. phone-triggered). The probe hands back what the page itself
    // reported and leaves its screenshot for design-verify, where a model
    // reads it (screenshot-reading.ts): this gate asks no model.
    // appDescription is what the screenshot judge is
    // told the app IS (`The app is described as: "…"` in vision-verify.ts) —
    // the user's ask, not the methodology. On the chat path op.task is stamped
    // AFTER slash expansion, so for `/greenfield a todo app` it is the marker
    // plus the whole SKILL.md body; userAuthoredRequest recovers
    // `/greenfield a todo app` and passes a non-expansion through unchanged.
    // The judge never needs the template: the mandated design spec reaches it
    // separately via getDesignSpec(opId) when the screenshot is read.
    const gate = await runRenderVerifyGate(op.id, { appUrl: op.appUrl, appDescription: userAuthoredRequest(op.task ?? "") });
    if (gate.shouldRetry) return { note: gate.nudge, next: "either" };
    if (gate.capReached) {
      // capReached → leave terminalReason="done" but the errors are already
      // drained; the user sees the broken preview + the model's "done".
      //
      // MINTED HERE, and this is the exact OPPOSITE of build-verify's
      // confirmation despite the family resemblance. That one is contingent
      // (its append is decided later, inside the epilogue) so it rides the
      // earned-fire seam; this one is already SPENT. render-verify.ts drained
      // the runtime errors into a nudge string it then throws away and does not
      // even increment the retry counter on this branch, so the evidence is
      // gone before `evaluate` returns and no later re-open puts it back.
      // Deferring the fire to a settled terminal would drop it on every turn
      // that got re-opened for some other reason — under-counting a real,
      // irreversible effect, which is the failure this whole event exists to
      // end.
      //
      // `gave-up`, not `nudge` (nothing was appended) and not `abort` (the turn
      // stays "done" and the op succeeds): the guard had errors in hand, had no
      // retries left, and let the model's "done" stand over a broken preview.
      recordGuardFire(op.id, turnIdx, gateSource("render-verify", "gave-up"));
    }
    return CONTINUE;
  },
);

/**
 * Build-verify gate (iteration 5). When the model says "done" on an op that
 * edited source but never reached a clean self-verify, the orchestrator runs
 * the project's OWN build/type-check itself and injects the REAL errors as the
 * next turn's user message — the model dodges the gentle "go verify" nudge, so
 * the environment verifies and hands back ground truth instead. The build
 * verdict is recorded into the verify-gate ledger, so a clean run lets "done"
 * stand AND records `clean`, while a red run loops (capped) and the label
 * stays `partial`. Mirrors render-verify: orchestrator gate, never a tool call.
 */
export const buildVerifyGate = observedGate(
  "build-verify",
  "command-exit",
  async ({ op, signal }) => {
    if (!opEditedSourceUnverified(op.id)) return CONTINUE;
    const gate = await runBuildVerifyGate(op, { signal });
    if (gate.shouldRetry) return { note: gate.nudge, next: "either" };
    if (gate.verifiedClean) {
      // The orchestrator ran the project's build itself and it PASSED, but the
      // model couldn't self-verify (blocked from running a build on source paths)
      // and may have wrapped up sounding unsure. Hold the green confirmation and
      // surface it below once we know the op truly ends this turn.
      return { reopen: false, buildVerifyConfirmation: gate.confirmation };
    }
    return CONTINUE;
  },
);

/**
 * Spec-probe gate (iteration 6, the flagship). Build-green ≠ behaviorally
 * correct: the model can ship code that compiles yet does the wrong thing, and
 * its own self-tests miss it because it wrote them looking at the same buggy
 * implementation. So — only once the build gate above is satisfied
 * (terminalReason still "done") and the op edited source — the harness has the
 * SAME active model author an acceptance check while blind to the code (spec +
 * file names only), then EXECUTES it. A real spec-assertion failure injects one
 * capped retry nudge; a probe that can't validly run is discarded, never nudged,
 * so a correct implementation is never false-flagged. Nudge-only: unlike
 * build-verify it records no verdict, because the probe's authorship is fallible
 * and must never demote the outcome label.
 */
export const specProbeGate = inferredGate("spec-probe", "check-author", async ({ op, turnIdx, signal }) => {
  if (!finishingChecksApply(op)) return null;
  // Starts spec-audit and regression-audit beside it (finishing-checks.ts).
  const gate = await finishingChecks(op, turnIdx, signal).probe;
  if (!gate.shouldRetry) return null;
  dropFinishingChecks(op.id, turnIdx);
  return raisedBy(gate);
});

/** What a check's reader raised. A check that hands back only text has that
 *  text put as the one point raised, so it still reaches the working model
 *  inside its reader's note and nowhere else. */
function raisedBy(check: { raised?: Raised; nudge: string }): Raised | null {
  return check.raised ?? (check.nudge ? { points: [check.nudge] } : null);
}

/** The op edited source and a frontier model has not already proven it. */
function finishingChecksApply(op: CompletionGateContext["op"]): boolean {
  return opEditedSourcePaths(op.id).length > 0 && !provenByFrontierModel(op);
}

/**
 * Spec-audit gate (the completeness gate). The executable gates above prove the
 * code compiles and behaves; none of them re-reads the REQUEST, so explicitly
 * requested work can be missing from a green build (a live user-facing string a
 * cleanup was told to remove). One fresh-context call: the same active model
 * re-reads the original request against the op's actual diff, conversation
 * hidden. Runs only when the op edited source. Nudge-only, fires at most once
 * per op, never demotes the label. Contract lives in spec-audit.ts.
 */
export const specAuditGate = inferredGate("spec-audit", "request-auditor", async ({ op, turnIdx, signal }) => {
  if (!finishingChecksApply(op)) return null;
  const gate = await finishingChecks(op, turnIdx, signal).spec;
  if (gate.ran) markSpecAudited(op.id);
  if (!gate.shouldRetry) return null;
  dropFinishingChecks(op.id, turnIdx);
  return raisedBy(gate);
});

/**
 * Regression-audit gate (the sixth gate). Complements spec-audit — that one
 * asks "did the diff satisfy the request?"; this one asks "did the diff break
 * something the request never mentioned?" A second fresh-context pass over
 * the SAME diff (plus a best-effort blast-radius consumer grep), checking for
 * consumer breakage, sensitive-data exposure, error-handling that masks
 * failures, and weakened tests — the four categories a green build/test run
 * and a completeness check both structurally miss. Runs only when the op
 * edited source. Nudge-only, fires at most once per op, never demotes the
 * label. Contract lives in regression-audit.ts.
 */
export const regressionAuditGate = inferredGate("regression-audit", "regression-auditor", async ({ op, turnIdx, signal }) => {
  if (!finishingChecksApply(op)) return null;
  const gate = await finishingChecks(op, turnIdx, signal).regression;
  dropFinishingChecks(op.id, turnIdx); // the last of the three: done with this turn's set
  if (gate.ran) markRegressionAudited(op.id);
  return gate.shouldRetry ? raisedBy(gate) : null;
});

/**
 * Design-verify gate (the fifth gate). Runs last of the app-quality gates —
 * only once the page reported no error and the app compiles and behaves. It
 * has the screenshot the render probe left read by the screenshot judge, and
 * puts what that model raised to the working model as its reading: that the
 * picture looks broken, or a low visual-design score. Capped, nudge-only
 * (records no verdict; never demotes the label). Contracts live in
 * screenshot-reading.ts and design-verify.ts.
 */
export const designVerifyGate = inferredGate("design-verify", "screenshot-judge", async ({ op }) => {
  const broken = await readScreenshot(op.id);
  if (broken) return broken;
  const gate = runDesignVerifyGate(op);
  return gate.shouldRetry ? raisedBy(gate) : null;
});

/**
 * Figures-verify. A turn that built a deliverable (a deck, a sheet, a report)
 * from outside figures does not say it is done until those figures are
 * checked against their sources and, if they do not match, corrected: the
 * check used to run a minute after the reply, so a deck could be emailed
 * before it was corrected (2026-11-24). It never sends the work back; it only
 * holds the "done", at most CHECK_BEFORE_DONE_WAIT_MS, after which the reply
 * goes out with the "checking…" note and the check lands on it later. What it
 * found is the note on the reply (figure-check-note.ts), and the agent hears
 * it in its pending notifications.
 */
export const figuresVerifyGate = inferredGate("figures-verify", "figure-checker", async ({ op, signal }) => {
  await checkFiguresBeforeDone(op, signal);
  return null;
});
