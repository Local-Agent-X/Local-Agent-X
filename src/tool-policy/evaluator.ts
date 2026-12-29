/**
 * Unified policy evaluator — closes F4 from DRY-AUDIT.md.
 *
 * These policy layers used to evaluate independently with no cross-awareness:
 *   - src/security/layer-core.ts (file/shell/network checks)
 *   - src/tool-policy/default-rules.ts (DEFAULT_POLICY allow/deny rules)
 *   - src/threat/tool-chain.ts (pre-tool-call restricted-mode check)
 *
 * (The arikernel deny-by-default layer is enforced natively via ariEvaluate in
 * src/tool-execution/enforce-policy.ts; its no-op mirror pack was removed —
 * the default-policy pack carries the same deny-by-default backstop here.)
 *
 * This module unifies dispatch: each layer becomes a `RulePack` with a sealed
 * list of rules + a pack-internal evaluator. The evaluator below iterates the
 * packs in priority order, short-circuits on the first deny, and emits a
 * structured audit log entry naming the pack and rule. Rule SEMANTICS are
 * unchanged — this is a dispatcher refactor.
 */
import { z } from "zod";

import { createLogger } from "../logger.js";
import type { BlockAction } from "../types.js";
import type { CallContext } from "../tool-execution/context.js";
import type { Consent } from "../autonomy/agent-in-command.js";

const logger = createLogger("policy.evaluator");

// ── Unified rule shape (introspection + audit) ─────────────────────────

export const RulePackRuleSchema = z.object({
  id: z.string(),
  kind: z.enum([
    "tool",          // matches by tool name / glob (default-policy)
    "action",        // matches by tool name + action (e.g. browser.evaluate)
    "shell",         // shell command checks (security layer)
    "file",          // file path checks (security layer)
    "network",       // url / host checks (security layer)
    "context",       // tool blocked in a call-context (cron / delegated)
    "rate-limit",    // per-session call cap
    "threat",        // session threat state (pre-tool-call)
    "default-deny",  // backstop — fail-closed deny
  ]),
  match: z.record(z.string(), z.unknown()).optional(),
  decision: z.enum(["allow", "approval-required", "deny"]),
  reason: z.string(),
});

export type RulePackRule = z.infer<typeof RulePackRuleSchema>;

// ── Pack-internal evaluation surface ───────────────────────────────────

export interface PolicyCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface PolicyEvalCtx {
  sessionId: string;
  callContext: CallContext;
}

export interface PackDeny {
  allowed: false;
  disposition?: "hard-deny";
  ruleId?: string;
  reason: string;
  recovery?: string;
  /** Plain-English user-facing summary; see SecurityDecision.userHint. */
  userHint?: string;
  /** A user-clickable way out of this block; see SecurityDecision.action. */
  action?: BlockAction;
  /** See SecurityDecision.tryLater. */
  tryLater?: string;
}

export interface PackApprovalRequired {
  allowed: false;
  disposition: "approval-required";
  ruleId?: string;
  reason: string;
  recovery?: string;
  userHint?: string;
  /** What the card asks the owner for (absent: an action). */
  consent?: Consent;
}

export interface PackAllow {
  allowed: true;
  ruleId?: string;
  reason?: string;
}

export type PackDecision = PackAllow | PackDeny | PackApprovalRequired;

/** Sealed pack record. `rules` is the descriptive surface (for introspection
 *  and audit); `evaluate` runs the actual decision against the pack's backing
 *  implementation. Both must agree on `id`. */
export interface RulePack {
  readonly id: string;
  readonly priority: number;
  readonly rules: readonly RulePackRule[];
  evaluate(call: PolicyCall, ctx: PolicyEvalCtx): PackDecision | Promise<PackDecision>;
}

// ── Evaluator decision ─────────────────────────────────────────────────

export interface EvaluatorDeny {
  allowed: false;
  disposition: "hard-deny" | "approval-required";
  deniedBy: { packId: string; ruleId?: string };
  reason: string;
  recovery?: string;
  /** Plain-English user-facing summary; see SecurityDecision.userHint. */
  userHint?: string;
  /** A user-clickable way out of this block; see SecurityDecision.action. */
  action?: BlockAction;
  /** See SecurityDecision.tryLater. */
  tryLater?: string;
  /** An approval-required pack's consent (PackApprovalRequired.consent). */
  consent?: Consent;
}

export interface EvaluatorAllow {
  allowed: true;
}

export type EvaluatorDecision = EvaluatorAllow | EvaluatorDeny;

// ── Main entry: evaluate(call, packs, ctx) ─────────────────────────────

/** Iterate packs in priority order; first deny wins. Each deny emits a
 *  structured audit log entry naming the pack and rule so the existing
 *  audit trail isn't lost in the refactor. */
export async function evaluate(
  call: PolicyCall,
  packs: readonly RulePack[],
  ctx: PolicyEvalCtx,
): Promise<EvaluatorDecision> {
  const ordered = [...packs].sort((a, b) => a.priority - b.priority);
  for (const pack of ordered) {
    const decision = await pack.evaluate(call, ctx);
    if (!decision.allowed) {
      logger.info(
        `[policy] DENY pack=${pack.id}` +
          (decision.ruleId ? ` rule=${decision.ruleId}` : "") +
          ` tool=${call.name} session=${ctx.sessionId} reason=${decision.reason}`,
      );
      return {
        allowed: false,
        disposition: decision.disposition ?? "hard-deny",
        deniedBy: { packId: pack.id, ruleId: decision.ruleId },
        reason: decision.reason,
        recovery: decision.recovery,
        userHint: decision.userHint,
        ...("action" in decision && decision.action ? { action: decision.action } : {}),
        ...("tryLater" in decision && decision.tryLater ? { tryLater: decision.tryLater } : {}),
        ...("consent" in decision && decision.consent ? { consent: decision.consent } : {}),
      };
    }
  }
  return { allowed: true };
}
