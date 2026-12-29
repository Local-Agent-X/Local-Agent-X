/**
 * Mid-turn stall check. Canonical-loop port of
 * src/agent-loop/middlewares/mid-turn-stale.ts, with a second trigger.
 *
 * Two ways a worker spins after MIN_ITERATION turns with nothing committed:
 *
 *   Branch 1 — flat evidence: the per-turn evidence count (maintained across
 *   turns in ctx.evidenceHistory) is unchanged for STALE_WINDOW turns. Same
 *   tools, same args, same empty results. Workers pivot autonomously; the
 *   interactive circuit-breaker retains its existing two-strike behavior.
 *
 *   Branch 2 — monotonous action: evidence is GROWING, but every turn in the
 *   window did nothing but call one non-committing external-action tool
 *   (browser) with no commit. This is the "looks busy, isn't progressing" spin
 *   — the agent clicks through a Google Calendar / consent / login page turn
 *   after turn, each click succeeds and counts as evidence, so Branch 1 never
 *   fires even though the goal isn't advancing. Nudge ONCE to force the agent
 *   to verify real progress or surface the blocker. No abort here: a browser
 *   filling a multi-field form looks identical to one stuck on a wall, and we
 *   can't tell them apart without goal-awareness — a nudge is curative for the
 *   stuck case and harmless to the progressing one, while an abort would kill
 *   real work.
 */
import { isWorkerOp, type CanonicalMiddleware } from "./types.js";
import { getMiddlewareState } from "./state.js";
import { isDispatchFailure } from "../types.js";
import { createLogger } from "../../logger.js";
import { autonomousStrategyPivot, restorePersistedPivot } from "./strategy-pivot.js";
import { createHash } from "node:crypto";
import { loopFactsOf } from "../../tool-registry.js";

const logger = createLogger("canonical-loop.mid-turn-stale");

const MIN_ITERATION = 5;
const STALE_WINDOW = 3;

// Tools that produce a real side effect (so they count as evidence) yet can be
// called turn after turn against a goal they can't reach — the
// "productive-looking spin": each row's `loop.spinProne`. Browser is the
// observed case (scrape / consent-wall loops); http_request is the obvious
// next member if it ever shows the same pattern. EVERY browser call reaches
// here, committing-looking or not: the gate below reads the NAME-ONLY tally,
// and `browser` is false there no matter what it clicked. An arg-aware split
// ("a navigate/scrape loop is spin, a submitted order is work") was tried and
// reverted — the measurement that killed it is in the beforeTurn comment.
const isSpinProne = (tool: string): boolean => loopFactsOf(tool).spinProne === true;

interface MidTurnStaleState {
  // Branch 1 two-strike flag.
  nudged: boolean;
  // Branch 2 one-shot flag.
  spinNudged: boolean;
  // Per-turn dominant spin-prone tool, "" when the turn was mixed/empty or
  // touched anything else (which breaks the monotony streak). Capped to the
  // window — only the recent tail matters.
  recentDominantTools: string[];
}

function createState(): MidTurnStaleState {
  return { nudged: false, spinNudged: false, recentDominantTools: [] };
}

function spinNudge(tool: string): string {
  return [
    `You've used the ${tool} tool on every one of the last ${STALE_WINDOW} turns and committed nothing.`,
    "Stop and check: are these actions actually getting you closer to what the user asked for, or are you repeating the same kind of action against the same wall?",
    "  - If a login, captcha, consent screen, or a page too dynamic to read is blocking you, you CANNOT click your way past it. Stop now and tell the user the exact blocker and what you need from them (credentials, API access, a different source).",
    "  - If you ARE making progress, continue — but say in one line what concretely advanced.",
  ].join("\n");
}

export const midTurnStaleMiddleware: CanonicalMiddleware = {
  name: "mid-turn-stale",

  // NOT gated to worker ops: the second-strike abort is the circuit-breaker
  // that caps a spinning interactive/voice turn. Gating it off let a looping
  // voice turn spam to max-iterations.
  beforeTurn(ctx) {
    if (isWorkerOp(ctx) && restorePersistedPivot(ctx)) return { kind: "continue" };
    if (ctx.turnIdx < MIN_ITERATION) return { kind: "continue" };
    // The question THIS gate asks: "is there ANY side effect on record I'd be
    // aborting on top of?" — abort safety, and it is load-bearing because
    // Branch 1's second strike on an interactive lane returns {kind:"abort"}.
    //
    //   Ledger INCLUDED — the agent's own planning counts. task_create was
    //   deliberately added to the committing registry so this brake would stop
    //   aborting turns mid-plan (see committing-tool-check.ts header), which is
    //   why this is NOT ctx.substantiveCommittingToolsThisOp: that set drops
    //   the task_* ledger to answer the completion gates' different question,
    //   "did the op do work on the USER'S request?".
    //
    //   NAME-ONLY, deliberately. An arg-aware tally (built from
    //   rowCommittedWork) was wired in here and REVERTED. It credits `browser`
    //   from COMMITTING_BROWSER_ACTION_BUTTONS — a 14-word regex over button
    //   text. Measured over 590 real browser calls in ~/.lax: 5 matched and 4
    //   of those were navigation, because `click_text "Purchase Orders"` (a
    //   left-nav link) contains `purchase`. Both ops it touched were 20+ turn
    //   INTERACTIVE browser runs, disarmed from turn 3 and turn 7 — i.e.
    //   clicking a nav link switched off the only circuit-breaker capping a
    //   spinning interactive turn. That regex cannot serve both readers:
    //   over-matching is the SAFE direction for failover suppression (it
    //   prevents a double purchase) and the UNSAFE one here (it disables a
    //   brake), so this site takes the tally page text cannot move.
    //   session/turn-lock.ts does take the arg-aware verdict, but for a
    //   different decision — whether a NEW turn may replace an in-flight one —
    //   where over-matching only refuses a replacement.
    //
    //   KNOWN GAP (pinned in mid-turn-stale.test.ts): the name-only tally
    //   answers false for browser / pdf / http_request, so a turn whose only
    //   work was a checkout click, a `pdf create` or an `http_request` POST
    //   reads as having committed nothing and CAN still be aborted by the
    //   second strike. Closing it needs a browser verdict that doesn't come
    //   from button text — not a re-swap of these two tallies.
    if (ctx.committingToolsThisOp.size > 0) return { kind: "continue" };

    const state = getMiddlewareState<MidTurnStaleState>(
      ctx.op.id,
      "mid-turn-stale",
      createState,
    );

    // Branch 1 — flat evidence.
    if (ctx.evidenceHistory.length >= STALE_WINDOW) {
      const tail = ctx.evidenceHistory.slice(-STALE_WINDOW);
      if (tail.every(v => v === tail[0])) {
        if (!state.nudged) {
          state.nudged = true;
          // The visible "you're spinning, change approach" nudge is worker-only
          // — on interactive/voice the model verbalizes it. Interactive turns
          // skip straight to silent first-strike; the second strike still
          // aborts (below), so the circuit-breaker that caps a spinning voice
          // turn stays intact.
          if (isWorkerOp(ctx)) {
            logger.warn(`first-strike nudge: evidence flat for ${STALE_WINDOW} turns`);
            return autonomousStrategyPivot(ctx, "flat-evidence");
          }
          logger.warn(`first-strike (interactive, silent): evidence flat for ${STALE_WINDOW} turns`);
          return { kind: "continue" };
        }
        if (isWorkerOp(ctx)) {
          logger.warn(`strategy pivot: evidence still flat after prior recovery`);
          return autonomousStrategyPivot(ctx, "flat-evidence");
        }
        logger.warn(`second-strike abort: evidence still flat after nudge`);
        return {
          kind: "abort",
          reason: "mid-turn-stale",
          message: "Mid-turn evidence stale (no progress after recovery nudge — likely browser tool selectors blind, auth wall, or wrong tool for the job)",
        };
      }
    }

    // Branch 2 — monotonous action. Fires on every lane: the whole point is to
    // make the model verbalize the blocker to the user, which is exactly what
    // we want spoken aloud / shown in chat.
    if (
      !state.spinNudged &&
      state.recentDominantTools.length >= STALE_WINDOW &&
      state.recentDominantTools.every(t => t !== "" && t === state.recentDominantTools[0])
    ) {
      state.spinNudged = true;
      const tool = state.recentDominantTools[0].split(":", 1)[0];
      logger.warn(`monotonous-action nudge: ${tool} dominated ${STALE_WINDOW} turns with no commit`);
      if (isWorkerOp(ctx)) return autonomousStrategyPivot(ctx, "monotonous-action");
      return { kind: "nudge", next: "either", message: spinNudge(tool), reason: "no-progress-spin" };
    }

    return { kind: "continue" };
  },

  // Record this turn's dominant tool for Branch 2. A turn counts toward the
  // monotony streak only when its sole successful tool is a spin-prone action
  // tool; any other tool, a mix, an empty turn, or all-failed results writes ""
  // and breaks the streak.
  afterToolExecution(ctx) {
    const state = getMiddlewareState<MidTurnStaleState>(
      ctx.op.id,
      "mid-turn-stale",
      createState,
    );
    const okResults = [] as typeof ctx.toolResults;
    for (const tr of ctx.toolResults) {
      // Failed (any flavor) or cancelled results don't count as successes.
      if (tr.status === "cancelled" || isDispatchFailure(tr.status)) continue;
      okResults.push(tr);
    }
    let dominant = "";
    const okTools = new Set(okResults.map(result => result.toolName));
    if (okTools.size === 1 && isSpinProne([...okTools][0])) {
      const only = [...okTools][0];
      const fingerprint = okResults.map(result => {
        const call = ctx.toolCalls.find(candidate => candidate.toolCallId === result.toolCallId);
        return `${JSON.stringify(call?.args ?? null)}\x00${result.content}`;
      }).join("\x00");
      dominant = `${only}:${createHash("sha1").update(fingerprint).digest("hex")}`;
    }
    state.recentDominantTools.push(dominant);
    if (state.recentDominantTools.length > STALE_WINDOW) state.recentDominantTools.shift();
    return { kind: "continue" };
  },
};
