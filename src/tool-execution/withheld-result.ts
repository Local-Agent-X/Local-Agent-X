/**
 * The result of an outside call in a chat the threat monitor has restricted:
 * whether the agent gets it, and what is said of the call when it doesn't. The
 * call that began the restriction never gives one. After that a call the
 * restriction does not cover gives its result as in any chat, a covered one
 * gives it only on the owner's yes to that call, and not when the result is
 * itself a new leak.
 *
 * What is said is true of the call: the one that began the restriction had
 * run; whether another went out is not known here (it may have been running
 * when the restriction began, or been stopped inside its tool); one refused
 * before it ran keeps its own refusal.
 */
import { buildDenyReason, restrictedCall } from "../tool-policy/packs/threat-engine-pack.js";
import type { RestrictionEvidence } from "../threat/threat-engine.js";
import type { ToolCallContext } from "./context.js";
import { answeredUnderRestriction, argsJudged, mayBeCovered, restrictionCovers } from "./restricted-call-gate.js";

function otherCallReason({ types, sinks }: RestrictionEvidence): string {
  return `Security restriction: this session recorded ${types.join(", ") || "confirmed breach"} evidence${sinks.length > 0 ? ` implicating ${sinks.join(", ")}` : ""}, `
    + "so this call's result is withheld. If the call went out, what it sent may have arrived. This is NOT a network failure.";
}

/** How the chat stood when the call came back, before its result was judged.
 *  `covered`: by where it was going when it ran, or where the browser is now,
 *  which a press can have taken to the leak's own site. */
export interface StandingBefore { restricted: boolean; covered: boolean }

const ran = (ctx: ToolCallContext): boolean => ctx.allowed && !ctx.result?.metadata?.deferredTo;

export async function standingBefore(ctx: ToolCallContext): Promise<StandingBefore> {
  mayBeCovered(ctx);
  if (!ctx.threatEngine?.isRestricted()) return { restricted: false, covered: false };
  return { restricted: true, covered: ran(ctx) && (ctx.restrictionCovered === true || await restrictionCovers(ctx)) };
}

/** Why this result is withheld, or null when the agent gets it. Asked once the
 *  engine has judged it; `newLeak`: it found one in this call. */
export function whyWithheld(ctx: ToolCallContext, before: StandingBefore, newLeak: boolean): string | null {
  const { threatEngine } = ctx;
  if (!ran(ctx) || !threatEngine?.isRestricted()) return null;
  if (before.restricted) {
    return before.covered && (newLeak || !answeredUnderRestriction(ctx)) ? otherCallReason(threatEngine.getRestrictionEvidence()) : null;
  }
  if (!restrictedCall(ctx.tc.name, argsJudged(ctx.tc.name, ctx.args))) return null;
  const evidence = threatEngine.getRestrictionEvidence();
  // Only a call whose tool did its work can be said to have run.
  return ctx.result?.isError ? otherCallReason(evidence) : buildDenyReason(evidence);
}
