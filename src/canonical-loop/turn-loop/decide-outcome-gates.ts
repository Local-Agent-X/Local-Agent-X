/**
 * Completion-gate table for decide-outcome.ts.
 *
 * decideTurnOutcome, once it has provisionally set terminalReason="done",
 * runs a fixed ordered chain of "should this turn actually end?" gates. Each
 * gate can veto the terminal by re-opening it (terminalReason → null), which
 * makes the worker drive one more turn (see decide-outcome.ts' continuation
 * comments). Historically this chain was a run of hand-inlined
 * `if (terminalReason === "done") { … }` blocks whose ordering — and the
 * subtle short-circuit that each block only runs while still "done" — lived
 * implicitly in source order.
 *
 * This module makes that ordering EXPLICIT and single-sourced: COMPLETION_GATES
 * is the one list, evaluated top to bottom, each entry a named gate. The
 * runner in decide-outcome.ts stops feeding gates the moment one re-opens the
 * turn (exactly the old `if (terminalReason === "done")` guard on every block),
 * so behavior is byte-for-byte identical to the inlined chain.
 *
 * A gate is pure w.r.t. the decision it returns (reopen or not); its documented
 * side effects (append a next-turn nudge, register app touches, stash the build
 * confirmation) are the same ones the inlined blocks performed, in the same
 * order — plus recording the fire an effect earns, which a gate does only where
 * that effect is already irreversible (guard-fire.ts carries the rule).
 *
 * The shared surface every gate implements lives in
 * decide-outcome-gate-contract.ts (re-exported below, so no import path
 * changed) and the five VERIFY gates — the ones that answer "does the WORK
 * hold up?" by running an external check on what the turn produced — live in
 * decide-outcome-verify-gates.ts. What stays here is this file's own
 * responsibility: the ORDER, plus the gates that answer "is this turn OVER?"
 * from state already in hand (interrupted-work reads the op's own steps,
 * unresolved-tool-intent the final text,
 * earned-done the open-steps list, late-inject the inject queue) and the one
 * that finishes the terminal (framework-serve). Behavior is unchanged: the
 * gate objects, their bodies, and COMPLETION_GATES' order are identical.
 */
import { createLogger } from "../../logger.js";
import { hasInjects, opConsumesInjects } from "../../agent-loop/inject-queue.js";
import { getSessionForOp } from "../../ops/session-bridge.js";
import { CONTINUE, gateSource } from "./decide-outcome-gate-contract.js";
import { gateTable, observedGate } from "./decide-outcome-gate-evidence.js";
import { recordGuardFire } from "./guard-fire.js";
import {
  buildVerifyGate,
  designVerifyGate,
  figuresVerifyGate,
  renderVerifyGate,
  regressionAuditGate,
  specAuditGate,
  specProbeGate,
} from "./decide-outcome-verify-gates.js";
import { runToolIntentGate } from "./tool-intent-gate.js";
import { runFailedCallGate } from "./failed-call-gate.js";
import { orphanedModulesGate } from "../middlewares/orphaned-modules.js";
import { earnedDoneNudge, endsWithOpenSteps } from "../middlewares/open-steps.js";
import { interruptedWorkNote } from "./interrupted-work.js";
import { OP_TYPE } from "../../ops/op-types.js";
import { selfPort } from "../../security/layer/loopback-grant.js";

/** The gate contract lives in its own leaf module (no gate, no table) so the
 *  definition modules and this one cannot form an import cycle. Re-exported
 *  here because this file is the address every consumer already imports from —
 *  decide-outcome-run-gates.ts, tool-intent-gate.ts and the tests. */
export type { CompletionGate } from "./decide-outcome-gate-evidence.js";
export type {
  CompletionGateContext,
  CompletionGateOutput,
  GateEvidence,
  GateHonestTerminal,
} from "./decide-outcome-gate-contract.js";

const logger = createLogger("canonical-loop.framework-serve");

/**
 * Unresolved-tool-intent gate. A "done" whose final text still holds
 * recognized tool-call SYNTAX is not a done at all — the call never ran (the
 * 2026-09-08 muse-glimmer incident). Purely syntactic, on ranges alone: the
 * extractor excises every promoted range, so whatever remains is unresolved
 * even in a turn that also dispatched real calls. First fire per op re-opens
 * with the canonical wire-format nudge; every later fire lets the turn end
 * WITH an honest terminal the runner appends only if the turn truly stays
 * "done". Contract lives in tool-intent-gate.ts.
 */
export const unresolvedToolIntentGate = observedGate(
  "unresolved-tool-intent",
  "final-text",
  (ctx) => {
    const gate = runToolIntentGate(ctx);
    // The table writes the note. A refused one wrote nothing, so it re-opens
    // nothing: the model would have no new instruction for the turn.
    if (gate.shouldRetry) return { note: gate.nudge, next: "carry-on" };
    if (gate.honestTerminal !== undefined) {
      // tool-intent-gate.ts: "First fire per op → one retry nudge; every later
      // fire → honestTerminal". Only the first speaks through a nudge, so
      // without this an op that leaked tool syntax on ten turns would read 1.
      //
      // `honest-terminal`, not `nudge`: nothing is appended for the model to
      // read, and not `abort` either — the turn stays "done". The shape is what
      // separates this fire from the retry nudge above — same gate, same name,
      // same turnIdx. The fire travels WITH the text and is minted by neither
      // this gate nor the chain: a later gate can still reopen the turn, and
      // even a settled terminal is only in-memory until commitTurn. Whoever
      // appends the text earns the fire.
      return {
        reopen: false,
        honestTerminal: {
          text: gate.honestTerminal,
          fire: gateSource("unresolved-tool-intent", "honest-terminal"),
        },
      };
    }
    return CONTINUE;
  },
);

/**
 * Earned-"done" gate (unattended lanes only). Before accepting a worker /
 * background / build op's "done" while its own task list still has open steps,
 * force ONE more turn pointed at "finish or justify stopping". This is the
 * model-agnostic equalizer for runs nobody is watching: a weak model that hands
 * over a partial and waits for "continue" gets that push exactly once.
 * Interactive chat is excluded (earnedDoneNudge returns null) — never loop a
 * turn out from under the user. Bounded to one fire per op, so the second pass
 * falls through to the loud-partial warning below.
 */
/**
 * Failed-call gate. A request ending on a tool call that failed operationally
 * ("error"/"timeout", never a policy block) reopens once with a note to try
 * another way or hand the user exactly what needs them. Contract lives in
 * failed-call-gate.ts.
 */
const failedCallGate = observedGate("failed-call", "tool-results", (ctx) => {
  const gate = runFailedCallGate(ctx);
  return gate.shouldRetry ? { note: gate.nudge, next: "either" } : CONTINUE;
});

/**
 * Orphaned-modules gate. A done-claim that leaves behind a module only the
 * request's changed or deleted files imported reopens once, naming the
 * modules. Reads the file system, not the model's words. Contract in
 * middlewares/orphaned-modules.ts.
 */
const orphanedModulesGateDef = observedGate("orphaned-modules", "import-graph", async ({ op }) => {
  const nudge = await orphanedModulesGate(op.id);
  return nudge ? { note: nudge, next: "either" } : CONTINUE;
});

/**
 * Interrupted-work gate. A "done" that is the reply to a message which arrived
 * while the run was working, with nothing changed since, reopens once with a
 * note that says so and leaves the model to carry on or to stop as the message
 * asked. Runs FIRST: whether this reply ends the work at all comes before
 * whether the work holds up, so a half-done change is not audited as finished
 * on the way to answering a question. Contract in interrupted-work.ts.
 */
const interruptedWorkGate = observedGate("interrupted-work", "step-record", ({ op, toolSummary }) => {
  const note = interruptedWorkNote(op, toolSummary ?? [], () => endsWithOpenSteps(op));
  return note ? { note, next: "either" } : CONTINUE;
});

const earnedDoneGate = observedGate("earned-done", "step-list", ({ op }) => {
  const nudge = earnedDoneNudge(op);
  return nudge ? { note: nudge, next: "either" } : CONTINUE;
});

/**
 * Late-inject re-check (CL-5). The pre-commit inject gate at the top ran BEFORE
 * the async verify gates (render/build/spec/design), each of which awaits —
 * yielding to the event loop so a user follow-up (pushInject that landed while
 * the turn was wrapping up) can arrive mid-turn. Re-read the queue here, the
 * LAST point the op is still `running` and session-bound: the very next step
 * (commitTurn in turn-loop.ts) fires transitionOp → succeeded, whose
 * state_changed synchronously runs releaseOpFromSession, so getSessionForOp
 * returns undefined from then on. Catching a late inject here keeps
 * terminalReason=null so the worker loops and drainInjectsIntoTurn pulls it in.
 * The worker-side gate could never see it — by the time the worker runs, the op
 * is already unbound from its session.
 */
const lateInjectGate = observedGate(
  "late-inject",
  "inject-queue",
  ({ op }) => {
    if (!opConsumesInjects(op.type)) return CONTINUE;
    const sessionId = getSessionForOp(op.id);
    if (sessionId && hasInjects(sessionId)) {
      // NAMED HERE, banked on the earned-fire seam — NOT minted at the branch.
      // Nothing downstream restores terminalReason, true; but the cancel bail
      // at turn-loop.ts does not RESTORE the terminal, it DISCARDS THE WHOLE
      // TURN, and this branch's entire effect is an in-memory
      // `terminalReason = null` on its way to that commit. A row minted here
      // survives a Stop the turn it describes does not — asserting a veto that
      // drove another turn when neither the vetoed turn nor the next one ever
      // existed. Its re-opening SIBLINGS are minted at the gate only because
      // appendNudgeAsUserMessage has already WRITTEN their message; there is no
      // comparable already-durable artifact here.
      // Reachable exactly in this gate's own window: the user types a follow-up
      // and hits Stop while the async verify gates run.
      //
      // `reopen`, not `nudge`: nothing was appended for the model to read. It
      // is driven one more turn and told nothing, because the thing it must
      // read is the user's inject, which drainInjectsIntoTurn pulls in next.
      //
      // turnIdx, not +1: the effect lands on THIS turn's terminal (vetoed).
      // The +1 convention belongs to a nudge, which is read on the next turn.
      return { reopen: true, reopenFire: gateSource("late-inject", "reopen") };
    }
    return CONTINUE;
  },
);

/**
 * Framework-serve gate (the live-server guarantee). A framework app_build's dev
 * server is registered by the verify adapter's smokeAndJudge — but ONLY when the
 * model's turn is natively "done" (app-build-verify-adapter.ts:148). P-1's
 * mutation-wrapup promotes a non-"done" turn to "done" downstream in
 * decide-outcome, AFTER the adapter already returned and skipped its
 * registration, so a framework build can terminate with NO dev server and render
 * a blank page (pawsit-dog-sitter-saas, 2026-07-12: installed + tsc-clean but
 * unreachable). Placed LAST so it fires only when no earlier gate re-opened —
 * i.e. the op is truly terminating this turn, whichever path produced the "done".
 * finalizeFrameworkBuild is idempotent (re-lease reuses the record's port) and a
 * no-op for static apps (returns {handled:false}), so a calculator gets nothing.
 * Side-effect only; never re-opens.
 */
const frameworkServeGate = observedGate(
  "framework-serve",
  "app-files",
  async ({ op, turnIdx }) => {
    if (op.type !== OP_TYPE.appBuild || !op.appUrl) return CONTINUE;
    const appName = op.appUrl.match(/\/apps\/([^/]+)\//)?.[1];
    if (!appName) return CONTINUE;
    try {
      const { finalizeFrameworkBuild } = await import("../adapters/app-build-finalize.js");
      const { workspacePath } = await import("../../config.js");
      const finalized = await finalizeFrameworkBuild(
        { appDir: workspacePath("apps", appName), appName, laxPort: selfPort(), registerServer: true },
        {},
      );
      // Counted on `handled && ok`, i.e. where the REPAIR LANDED — the same
      // rule every other fire follows (`abort` on the bubble that was really
      // emitted, `rewrite` on the arg that was really stripped). `handled`
      // alone is only "the gate recognised a framework app": with `ok:false`
      // this op ends with no server registered, which is the state the gate
      // exists to prevent, so a `repair` row there would assert a repair that
      // did not happen. A failed attempt is not lost — it is the one path that
      // logs a warning (below), and the ledger names it as uncounted so a low
      // count is read against the warn line rather than as a dead gate.
      //
      // Minted at the branch like late-inject's, and for a stronger reason:
      // this is a side effect on the WORLD (a leased port, a registered dev
      // server, possibly a static build) that has already happened and that
      // neither a later gate nor a Stop can take back.
      if (finalized.handled && finalized.ok) {
        recordGuardFire(op.id, turnIdx, gateSource("framework-serve", "repair"));
      }
      if (finalized.handled && !finalized.ok) {
        logger.warn(`op=${op.id} dev-server registration failed for "${appName}": ${finalized.message}`);
      }
    } catch (e) {
      logger.warn(`op=${op.id} dev-server registration threw for "${appName}": ${(e as Error).message}`);
    }
    return CONTINUE;
  },
);

/**
 * The single ordering source for the completion gates. Evaluated top to bottom
 * by decide-outcome.ts; the chain short-circuits on the first gate that
 * re-opens the turn. This order is load-bearing (interrupted-work asks whether
 * the reply ends the work at all, before any gate that checks the work; build
 * must clear before the spec probe runs; the late-inject re-check must run
 * AFTER the awaiting gates;
 * framework-serve runs LAST so it registers only on a real terminal) and MUST
 * match the sequence documented in decide-outcome.ts.
 */
export const COMPLETION_GATES = gateTable([
  interruptedWorkGate,
  renderVerifyGate,
  buildVerifyGate,
  specProbeGate,
  specAuditGate,
  // Different question from spec-audit (did the diff satisfy the request?):
  // did the diff break something the request never mentioned? Runs right
  // after spec-audit so both fresh-context passes sit together at the front
  // of the chain, before the state-only gates below. Contract in
  // regression-audit.ts.
  regressionAuditGate,
  // Dead modules a removal left behind: green type-check, clean grep, and no
  // diff to audit. Contract in middlewares/orphaned-modules.ts.
  orphanedModulesGateDef,
  designVerifyGate,
  // Holds the "done" of a turn that built a deliverable from outside figures
  // until they are checked (and corrected); never re-opens. Contract in
  // decide-outcome-verify-gates.ts.
  figuresVerifyGate,
  // A "done" whose final text still holds tool-call syntax is not a done at
  // all — the call never ran. Sits BEFORE earned-done so the retry goes to
  // reissuing the call, not to an open-steps push. Contract in tool-intent-gate.ts.
  unresolvedToolIntentGate,
  // A request ending on a failed call gets one more attempt before the
  // open-steps push, which asks a different question. Contract in failed-call-gate.ts.
  failedCallGate,
  earnedDoneGate,
  lateInjectGate,
  frameworkServeGate,
]);

/** The gate names, in order — the documented sequence, for tests/tooling. */
export const COMPLETION_GATE_ORDER: readonly string[] = COMPLETION_GATES.map(g => g.name);
