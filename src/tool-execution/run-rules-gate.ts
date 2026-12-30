// The gate that asks what the session has read before a call that reaches
// outside the app: the command line first (a known secret on it, tainted bytes
// in it), then the outbound payload, then the run rules (run-rules.ts) with
// the taint neither could clear.
//
// The model cannot supply taint: it is read from the runtime's own record,
// keyed by the session.

import { USER_HINTS } from "../types.js";
import { getKernelTaintSources } from "../data-lineage/index.js";
import { hasCapability } from "../tool-registry.js";
import { knownSecretShellBlock, taintedShellBlockReason } from "./shell-block-guidance.js";
import { wordsForSecrets } from "./pasted-secret-gate.js";
import { outboundIsTaintFree, UNTRUSTED_CONTENT_SOURCES, withoutUntrustedContent } from "./taint-scope.js";
import { judgeByRun, reachesOutside } from "./run-rules.js";
import { runRuleBlocker, runRuleResult } from "./run-rules-block.js";
import { egressAggregateGate, type EgressBlocker } from "./egress-gates.js";
import { terminate, CONTINUE, type PhaseOutcome, type ToolCallContext } from "./context.js";

const isUntrusted = (label: string): boolean => UNTRUSTED_CONTENT_SOURCES.has(label);

/** A shell command that carries tainted or secret bytes. The layer in the
 *  metadata is what the chat keys "Declassify & retry" on. */
function taintedShellRefusal(ctx: ToolCallContext, labels: string[]): PhaseOutcome | null {
  const reason = taintedShellBlockReason(ctx.tc.name, labels, ctx.sessionId || "default", ctx.args);
  if (!reason) return null;
  return terminate(ctx, {
    rendered: "model",
    result: {
      content: reason,
      isError: true,
      status: "blocked",
      metadata: {
        layer: "tainted-shell",
        clearable: "declassify",
        userHint: USER_HINTS.policy,
        recovery: "If the sensitive read that quarantined this session was intended and safe, ask the user to click \"Declassify & retry\" on this blocked card in the chat, then retry. That button is the only declassify control — do not send them to Settings.",
      },
    },
    allowed: false,
  });
}

/** `alsoBlockedBy` names, without side effects, what else would refuse an
 *  outbound call, so one answer carries every reason (SC-10). */
export async function runRulesGate(ctx: ToolCallContext, alsoBlockedBy: (ctx: ToolCallContext) => EgressBlocker[]): Promise<PhaseOutcome> {
  const { tc, args } = ctx;
  if (!reachesOutside(tc.name)) return CONTINUE;
  const sessionId = ctx.sessionId || "default";

  // Refused whatever the session has read: the command line is the one way out
  // the outbound scan does not cover. A value the user wrote may be used.
  const knownSecret = knownSecretShellBlock(tc.name, args, wordsForSecrets(ctx));
  if (knownSecret) return terminate(ctx, { rendered: "model", result: knownSecret, allowed: false });

  // Only a payload that carries the bytes is refused, never the sequence "read
  // the web, then ran a command": that refused `npm test` after reading docs.
  let labels = getKernelTaintSources(sessionId);
  if (hasCapability(tc.name, "shell") && labels.some(isUntrusted)) {
    const refusal = taintedShellRefusal(ctx, labels);
    if (refusal) return refusal;
    labels = withoutUntrustedContent(labels);
  }
  if (outboundIsTaintFree(sessionId, tc.name, args, labels)) labels = withoutUntrustedContent(labels);

  const verdict = judgeByRun({ toolName: tc.name, args, taintLabels: labels, runId: ctx.operationId ?? ctx.runId, sessionId: ctx.sessionId });
  if (verdict.allowed) return CONTINUE;
  if (hasCapability(tc.name, "egress")) return egressAggregateGate(ctx, [runRuleBlocker(verdict, labels), ...alsoBlockedBy(ctx)]);
  return terminate(ctx, { rendered: "model", result: runRuleResult(verdict, labels), allowed: false });
}
