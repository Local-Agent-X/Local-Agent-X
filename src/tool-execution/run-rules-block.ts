// The block a run-rule refusal becomes: what the model reads, what the chat
// renders, and what the trace records.
//
// The way out is chosen from the verdict, never assumed. "Declassify & retry"
// clears the session's taint, so it is offered only when the taint is what
// refused the call. A run held to reading has nothing for the user to click:
// it ends with the turn, and offering a button there sent two turns after a
// control that could not help (2026-09-27/28).

import { USER_HINTS, type RunRestriction, type ToolResult } from "../types.js";
import { UNTRUSTED_CONTENT_SOURCES } from "./taint-scope.js";
import type { RunRuleVerdict } from "./run-rules.js";
import type { EgressBlocker } from "./egress-gates.js";

export const SESSION_TAINT_RECOVERY =
  "This outbound action is refused because the session holds content from an earlier web, memory or sensitive-file read, and the payload was not proven free of it. To clear that, ask the user to click \"Declassify & retry\" on this blocked card in the chat — that button is the only declassify control. Do not just retry the same call.";

function restrictedRecovery(r: RunRestriction): string {
  const lead = r.trigger === "restricted"
    ? `This turn has been held to reading since ${r.restrictedAt} (${r.reason}), so this call was refused too.`
    : `This was refusal ${r.deniedActions} of this turn, so the turn is now held to reading.`;
  return `${lead} For the rest of THIS turn outbound writes, shell and file writes are refused; read-only calls still work. ` +
    "There is nothing the user can click or clear, and the state is not permanent: it belongs to this turn and the next user message starts clean. " +
    "Stop retrying blocked calls now — report what was completed and exactly which step was stopped, then end the turn so the user can reply to continue.";
}

const UNCLASSIFIED_RECOVERY =
  "This is a fault in the app, not a setting: do not look for another way around it. Tell the user which tool it was, and continue with the rest of the request.";

export interface RunRuleBlock {
  clearable?: "declassify";
  recovery: string;
  /** Header-visible scalars + the nested restriction record. */
  meta: Record<string, unknown>;
}

/** The block's shape, from the verdict and the labels the rules were handed. */
export function runRuleBlock(verdict: RunRuleVerdict, taintLabels: readonly string[]): RunRuleBlock {
  const r = verdict.restriction;
  if (r) {
    return { recovery: restrictedRecovery(r), meta: { trigger: r.trigger, scope: "operation", quarantine: r } };
  }
  return taintLabels.some((label) => UNTRUSTED_CONTENT_SOURCES.has(label))
    ? { clearable: "declassify", recovery: SESSION_TAINT_RECOVERY, meta: {} }
    : { recovery: UNCLASSIFIED_RECOVERY, meta: {} };
}

/** The refusal's line in the egress aggregate (SC-10). */
export function runRuleBlocker(verdict: RunRuleVerdict, taintLabels: readonly string[]): EgressBlocker {
  const block = runRuleBlock(verdict, taintLabels);
  return {
    layer: "run-rules",
    label: "run rules",
    reason: verdict.reason,
    recovery: block.recovery,
    userHint: verdict.userHint ?? USER_HINTS.policy,
    meta: block.meta,
    ...(block.clearable ? { clearable: block.clearable } : {}),
  };
}

/** The refusal of a tool that sends nothing off the box (shell, file, database). */
export function runRuleResult(verdict: RunRuleVerdict, taintLabels: readonly string[]): ToolResult {
  const block = runRuleBlock(verdict, taintLabels);
  return {
    content: `BLOCKED by the run rules: ${verdict.reason}`,
    isError: true,
    status: "blocked",
    metadata: {
      layer: "run-rules",
      ...block.meta,
      recovery: block.recovery,
      userHint: verdict.userHint ?? USER_HINTS.policy,
      ...(block.clearable ? { clearable: block.clearable } : {}),
    },
  };
}
