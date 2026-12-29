/**
 * The result of an outside call in a chat the threat monitor has restricted is
 * withheld from the agent, and what is said of the call is true of it: the call
 * that began the restriction had run; whether another went out is not known
 * here (it may have been running when the restriction began, or been stopped
 * inside its tool); one refused before it ran keeps its own refusal.
 */
import { buildDenyReason, restrictedCall } from "../tool-policy/packs/threat-engine-pack.js";
import type { ToolCallContext } from "./context.js";

function otherCallReason({ types, sinks }: { types: string[]; sinks: string[] }): string {
  return `Security restriction: this session recorded ${types.join(", ") || "confirmed breach"} evidence${sinks.length > 0 ? ` implicating ${sinks.join(", ")}` : ""}, `
    + "so this call's result is withheld. If the call went out, what it sent may have arrived. This is NOT a network failure.";
}

/** Why this result is withheld, or null when the agent gets it. Asked once the
 *  engine has judged it; `restrictedBefore`: the chat was restricted already. */
export function whyWithheld(ctx: ToolCallContext, restrictedBefore: boolean): string | null {
  const { threatEngine } = ctx;
  if (!threatEngine?.isRestricted() || !restrictedCall(ctx.tc.name, ctx.args)) return null;
  if (!ctx.allowed || ctx.result?.metadata?.deferredTo) return null;
  const evidence = threatEngine.getRestrictionEvidence();
  // Only a call whose tool did its work can be said to have run.
  return !restrictedBefore && !ctx.result?.isError ? buildDenyReason(evidence) : otherCallReason(evidence);
}
