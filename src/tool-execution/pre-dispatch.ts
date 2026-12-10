/**
 * Pre-dispatch gate chain â€” the checks every tool call must pass before
 * execution, regardless of which dispatcher routed it. Both the chat-path
 * (canonical-loop/chat-tool-dispatcher.ts) and the AriKernel-path
 * (packages/arikernel/tool-executors/*) call this, closing F3 from DRY-AUDIT.md.
 *
 * Policy evaluation is unified through src/tool-policy/evaluator.ts (F4).
 * Five packs (spend-cap, security-layer, default-policy, threat-engine,
 * egress-refutation) are evaluated in one pass; session-policy /
 * RBAC / approval remain per-user gates outside the pack mechanism.
 */
import type { SecurityLayer } from "../security/index.js";
import { consentOfRisk, inCommand, type Consent } from "../autonomy/agent-in-command.js";
import { classifyToolRisk } from "../autonomy/risk.js";
import { installedToolPolicy, type ToolPolicy } from "../tool-policy/index.js";
import type { ThreatEngine } from "../threat/threat-engine.js";
import type { RBACManager, Role } from "../rbac.js";
import {
  decisionRequiresPrompt,
  decisionDenies,
  applyIrreversibleFloor,
  destructiveOperationReason,
} from "../approval-manager.js";
import type { CapabilityClass } from "../tool-registry.js";
import { shellCommandWritesFiles } from "../security/layer/index.js";
import { enforceProtectedSettingGate, ProtectedSettingDenied, ProtectedSettingNeedsApproval } from "./protected-setting-gate.js";
import { supervisedEvaluateBlock } from "./supervised-browser-gate.js";
import { computerRedirectBlock, killSwitchBlock, screenCaptureRedirectBlock } from "./kill-switch-gates.js";
import type { BlockAction, ServerEvent } from "../types.js";
import { USER_HINTS } from "../types.js";
import { evaluate as evaluatePolicy, type RulePack } from "../tool-policy/evaluator.js";
import { makeSecurityLayerPack } from "../tool-policy/packs/security-layer-pack.js";
import { makeDefaultPolicyPack } from "../tool-policy/packs/default-policy-pack.js";
import { makeThreatEnginePack } from "../tool-policy/packs/threat-engine-pack.js";
import { resolvePreDispatchDeps, type PreDispatchDeps, type ResolvedPreDispatchDeps } from "./pre-dispatch-deps.js";
import { shellTreeDeleteScope } from "./tree-delete-scope.js";
import { approvalCardText } from "./approval-card-text.js";
import { formatConstraintSource } from "../canonical-loop/public/plan-ledger.js";
import type { CallContext } from "./context.js";

export type { PreDispatchDeps, PreDispatchApprovalManager, PreDispatchRuntimeFlags } from "./pre-dispatch-deps.js";

export type ToolBlockedStage =
  | "session-policy"
  | "security"
  | "rbac"
  | "tool-policy"
  | "threat"
  | "arikernel"
  | "approval";

export class ToolBlocked extends Error {
  readonly stage: ToolBlockedStage;
  readonly disposition: "hard-deny" | "approval-required";
  readonly reason: string;
  readonly recovery?: string;
  /** Plain-English user-facing summary; see SecurityDecision.userHint. */
  readonly userHint?: string;
  /** A user-clickable way out of this block; see SecurityDecision.action. */
  readonly action?: BlockAction;
  /** On an approval-required block: what the card asks the owner for, when
   *  it is more than an action (autonomy/agent-in-command.ts). */
  readonly consent?: Consent;
  constructor(details: { stage: ToolBlockedStage; disposition?: "hard-deny" | "approval-required"; reason: string; recovery?: string; userHint?: string; action?: BlockAction; consent?: Consent }) {
    const disposition = details.disposition ?? "hard-deny";
    super(`${disposition === "approval-required" ? "APPROVAL REQUIRED by" : "BLOCKED by"} ${details.stage}: ${details.reason}`);
    this.name = "ToolBlocked";
    this.stage = details.stage;
    this.disposition = disposition;
    this.reason = details.reason;
    this.recovery = details.recovery;
    this.userHint = details.userHint;
    this.action = details.action;
    this.consent = details.consent;
  }
}

export interface ToolCallShape {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface PreDispatchCtx {
  sessionId: string;
  callContext: CallContext;
  /** Canonical op id â€” keys the per-op instruction ledger (user-stated run
   *  constraints, e.g. "don't edit any code"). Absent for non-op callers
   *  (ARI bridge, MCP, ad-hoc dispatches), which skips the op-prohibition
   *  gate entirely (fail-open). */
  opId?: string;
  skipSessionPolicy?: boolean;
  security?: SecurityLayer;
  rbac?: { manager: RBACManager; role: Role };
  toolPolicy?: ToolPolicy;
  threatEngine?: ThreatEngine;
  approval?: { onEvent: (event: ServerEvent) => void; context?: string };
  /** Overrides for the module singletons the gate chain reads (runtime config
   *  kill-switches, local-only policy, instruction ledger / plan mode,
   *  autonomy profile, approval manager, singleton-backed packs). Absent
   *  fields fall back to the live singletons â€” production callers pass
   *  nothing; tests inject fakes here instead of vi.mock. */
  deps?: PreDispatchDeps;
}

/** One entry per capability class the instruction ledger can prohibit.
 *  `verb` phrases the user's restriction back to the model; `recovery` tells
 *  it how to proceed without the tool. A class without an entry simply isn't
 *  op-prohibitable at this gate. */
const OP_PROHIBITION_GUIDANCE: ReadonlyArray<{ cls: CapabilityClass; verb: string; recovery: string }> = [
  { cls: "workspace-write", verb: "edit or write files", recovery: "Propose the change in your reply (e.g. as a diff or step-by-step instructions) instead of modifying files." },
  { cls: "egress", verb: "browse or send data over the network", recovery: "Work from local files and what is already in context; don't retry network tools." },
  { cls: "shell", verb: "run shell commands", recovery: "Use direct file tools (read/write/edit) if those are allowed, or tell the user the exact command to run themselves." },
  { cls: "sensitive-read", verb: "read secrets or credentials", recovery: "Read other files normally; leave secret and credential files alone, and ask the user if the task truly needs one." },
];

/** Map pack id â†’ ToolBlocked stage so the existing caller-side stage map
 *  (in tool-execution/execute-tool.ts) keeps working unchanged. */
const PACK_TO_STAGE: Record<string, ToolBlockedStage> = {
  "spend-cap": "tool-policy",
  "security-layer": "security",
  "default-policy": "tool-policy",
  "threat-engine": "threat",
  "egress-refutation": "threat",
};

export async function assertToolCallAllowed(
  call: ToolCallShape,
  ctx: PreDispatchCtx,
): Promise<void> {
  const d = resolvePreDispatchDeps(ctx.deps);

  // Per-session gate (not a rule pack â€” session-scoped runtime toggle).
  if (!ctx.skipSessionPolicy) {
    const sessionBlock = d.checkSessionPolicy(ctx.sessionId, call.name, call.args as Record<string, unknown>);
    if (sessionBlock) throw new ToolBlocked({ stage: "session-policy", reason: sessionBlock });
  }

  // Category-level kill-switches from Settings â†’ Security â†’ Tool Policy.
  // These sit ABOVE the rule packs so a flipped-off category short-circuits
  // before any rule eval. Cheap, predictable, user-visible.
  const cfg = d.getRuntimeConfig();
  const localOnly = await d.localOnlyToolDecision(call.name, call.args as Record<string, unknown>, cfg);
  if (!localOnly.allowed) {
    throw new ToolBlocked({
      stage: "tool-policy",
      reason: localOnly.reason!,
      recovery: "Disable strict local-only mode in Settings â†’ Security only when the user explicitly wants remote access.",
      userHint: USER_HINTS.policy,
    });
  }
  // Category kill-switches (shell / http / browser / computer control) come
  // from the declarative table in kill-switch-gates.ts â€” one shared recovery
  // template guarantees every block names the exact `setting` field, so an
  // agent is never left guessing at the wrong layer (tool-policy rules, HTTP
  // endpoints). See that module's header for the incident that motivated it.
  const killSwitch = killSwitchBlock(call.name, cfg);
  if (killSwitch) {
    throw new ToolBlocked({
      stage: "tool-policy",
      reason: killSwitch.reason,
      recovery: killSwitch.recovery,
      userHint: USER_HINTS.killSwitch,
    });
  }
  // Screen-capture redirect: a session that owns a live in-app browser view
  // and calls screen_capture WITHOUT the explicit target:"os-screen" override
  // is almost always trying to see its own browser pane â€” deny with the right
  // move spelled out (browser {action:"screenshot"}) instead of letting it
  // guess coordinates off a whole-monitor image. Live session state, not
  // config, so it sits beside (not in) the kill-switch table; the getter is
  // lazy so the browser subsystem is only consulted for screen_capture calls.
  // Its actuation sibling: `computer` coordinate actions (click/move/drag)
  // while a live in-app view exists are the same escape hatch one step later
  // â€” a failed browser interaction falling back to blind monitor-pixel
  // clicks on the agent's own pane. Both gates share the redirect shape; the
  // computer override token (target:"os-desktop") is deliberately distinct.
  const redirect =
    (await screenCaptureRedirectBlock(call, () => d.hasInAppBrowserView(ctx.sessionId))) ??
    (await computerRedirectBlock(call, () => d.hasInAppBrowserView(ctx.sessionId)));
  if (redirect) {
    // No USER_HINTS entry fits (the `policy` hint points at tool-policy.json â€”
    // the wrong layer here); the reason is already user-comprehensible.
    throw new ToolBlocked({
      stage: "tool-policy",
      reason: redirect.reason,
      recovery: redirect.recovery,
    });
  }
  // Supervised browser mode. DEFAULT OFF â€” the in-app browser is autonomous,
  // so browser.evaluate runs without a prompt (a sibling chunk sets the
  // tool-policy default to allow). When the user opts INTO supervision, the gate
  // restores confirm-on-evaluate EXCEPT on the general trusted-origin allowlist.
  // The site-agnostic decision lives in supervised-browser-gate.ts (which
  // consults src/browser/trusted-origins.ts); fail SAFE toward approval.
  const supervised = await supervisedEvaluateBlock(cfg.supervisedBrowser, call, () =>
    d.getBrowserCurrentUrl(ctx.sessionId),
  );
  if (supervised) {
    throw new ToolBlocked({
      stage: "approval",
      disposition: "approval-required",
      reason: supervised.reason,
      recovery: supervised.recovery,
      userHint: USER_HINTS.policy,
    });
  }

  // Per-op user prohibitions â€” the instruction ledger records capability
  // classes the USER forbade for this op ("don't edit anything", "no
  // network") â€” plus the session's ENFORCED PLAN MODE, a standing mandate the
  // user flips via the Plan toggle that forbids the mutation classes until
  // they approve. Sits beside the kill-switches: same shape (cheap,
  // predictable, user-stated), narrower scope. Keyed on CAPABILITY CLASS via
  // hasCapability â€” never literal tool names â€” so synonyms (ari_file,
  // process_start, browser_navigate) are gated identically to canonicals.
  // FAIL-OPEN: no opId + plan mode off, or an absent/empty ledger, fires
  // nothing; unconstrained ops are untouched.
  const opForbids = (cls: CapabilityClass): boolean =>
    ctx.opId !== undefined && d.opForbidsCapability(ctx.opId, cls);
  const capForbidden = (cls: CapabilityClass): boolean =>
    opForbids(cls) || d.planModeForbidsCapability(ctx.sessionId, cls);
  {
    for (const { cls, verb, recovery } of OP_PROHIBITION_GUIDANCE) {
      if (!capForbidden(cls)) continue;
      if (!d.hasCapability(call.name, cls, call.args as Record<string, unknown>)) continue;
      // A user's sensitive-read ban names secrets, credentials, keys â€” never
      // every read. Class-wide, "keep credential files off-limits" hard-denied
      // read/grep/bash on a delegated release's own repo. Plan mode's rule
      // stays class-wide.
      if (
        cls === "sensitive-read" &&
        !d.planModeForbidsCapability(ctx.sessionId, cls) &&
        !d.callReadsSensitivePath(call.name, call.args as Record<string, unknown>, ctx.sessionId)
      ) continue;
      // Plan mode gets its own wording â€” only the user's toggle lifts it, so
      // "ask the user to lift the restriction" would be misleading half-advice.
      if (!opForbids(cls)) {
        throw new ToolBlocked({
          stage: "tool-policy",
          disposition: "hard-deny",
          reason: `Enforced plan mode is on for this session; this ${call.name} call would ${verb} and is blocked. Finish your research, then call exit_plan_mode with a \`summary\` of your plan â€” the user is shown an approval card, and only their approval (or the Plan toggle) ends plan mode.`,
          recovery,
          userHint: USER_HINTS.planModeEnforced,
        });
      }
      throw new ToolBlocked({
        stage: "tool-policy",
        disposition: "hard-deny",
        // The quoted source phrase makes a ledger misextraction diagnosable.
        reason: `The user asked you not to ${verb} in this request${formatConstraintSource(d.opConstraintPhrases(ctx.opId ?? ""))}; this ${call.name} call is blocked. Respond without it, or ask the user to lift the restriction.`,
        recovery,
        userHint: USER_HINTS.policy,
      });
    }

    // Shell escape hatch for a workspace-write ban: bash/process_start are
    // SHELL-class, so the capability loop above never catches a shell command
    // that WRITES files (`sed -i`, `cat > f`, a heredoc, `cp`, `rm`â€¦). When
    // workspace writes are forbidden (user-stated OR enforced plan mode),
    // block a mutating shell command too â€” read-only shell (grep/ls/cat)
    // stays allowed. Best-effort: a bespoke interpreter one-liner can still
    // slip past static analysis; the post-hoc mutation gates catch that.
    if (capForbidden("workspace-write") && d.hasCapability(call.name, "shell")) {
      const cmd = (call.args as { command?: unknown } | undefined)?.command;
      if (typeof cmd === "string" && shellCommandWritesFiles(cmd)) {
        const cause = opForbids("workspace-write")
          ? `The user asked you not to edit or create files in this request${formatConstraintSource(d.opConstraintPhrases(ctx.opId ?? ""))}`
          : "Enforced plan mode is on for this session";
        throw new ToolBlocked({
          stage: "tool-policy",
          disposition: "hard-deny",
          reason: `${cause}, and this shell command writes to the filesystem â€” so it is blocked. Read-only shell (grep, ls, cat) is fine; to change a file, either keep the command read-only or tell the user the exact command to run themselves.`,
          recovery: "Run the command read-only, or report the change for the user to apply.",
          userHint: opForbids("workspace-write") ? USER_HINTS.policy : USER_HINTS.planModeEnforced,
        });
      }
    }
  }

  // Per-role gate (not a rule pack â€” RBAC is a principal property).
  if (ctx.rbac) {
    const d = ctx.rbac.manager.checkTool(ctx.rbac.role, call.name);
    if (!d.allowed) {
      throw new ToolBlocked({
        stage: "rbac",
        reason: d.reason,
        recovery:
          "This role lacks the permission to call this tool. Use a different tool or ask the user to elevate.",
        userHint: d.userHint ?? USER_HINTS.policy,
      });
    }
  }

  await applyRulePacks(call, ctx, d);

  // User-owned security controls (kill-switches, approval mode, browser
  // identity/secrecy, local-only, developer_mode). The agent may REQUEST one;
  // it may never self-apply one. Autonomous runs are refused outright;
  // interactive runs require a fresh explicit approval every time, which
  // outranks any remembered grant or permissive autonomy profile â€” so an
  // approval here is terminal and skips the generic profile gate below.
  // The invariant and its incident history live in protected-setting-gate.ts.
  try {
    const outcome = await enforceProtectedSettingGate(call, ctx, d.getApprovalManager());
    if (outcome === "approved") return;
  } catch (err) {
    if (err instanceof ProtectedSettingNeedsApproval) {
      throw new ToolBlocked({ stage: "approval", disposition: "approval-required", reason: err.reason, userHint: USER_HINTS.policy, consent: err.consent });
    }
    if (err instanceof ProtectedSettingDenied) {
      throw new ToolBlocked({
        stage: "approval",
        reason: err.reason,
        ...(err.recovery !== undefined ? { recovery: err.recovery } : {}),
        userHint: err.userHint,
      });
    }
    throw err;
  }

  await profileConsentGate(call, ctx, d);
}

/**
 * Per-user gate (not a rule pack â€” interactive consent driven by the
 * active autonomy profile). The four-valued Decision branches into:
 * run silently, prompt the user, or block outright.
 */
async function profileConsentGate(call: ToolCallShape, ctx: PreDispatchCtx, d: ReturnType<typeof resolvePreDispatchDeps>): Promise<void> {
  if (ctx.approval && ctx.callContext === "local") {
    // Same reclassification as tool-execution/require-approval.ts: an
    // irreversible operation is decided by the profile's destructive tier â€”
    // no confirm floor above the profile table.
    const destructive = destructiveOperationReason(call.name, call.args, shellTreeDeleteScope(call.name, call.args, ctx.sessionId));
    const work = { operationId: ctx.opId, callContext: ctx.callContext };
    let decision = destructive
      ? d.getRiskDecision("destructive", ctx.sessionId, work)
      : d.getToolDecision(call.name, ctx.sessionId, work);

    // Irreversible-action floor (this block is already local-only): force one
    // confirm before a truly-unrecoverable shell op even if the profile allows
    // it silently. See applyIrreversibleFloor. Agent in Command's rules are
    // the ones that never add it (require-approval.ts).
    if (!inCommand({ sessionId: ctx.sessionId, ...work })) {
      decision = applyIrreversibleFloor(decision, call.name, call.args, undefined, shellTreeDeleteScope(call.name, call.args, ctx.sessionId));
    }

    if (decisionDenies(decision)) {
      throw new ToolBlocked({
        stage: "approval",
        reason: `BLOCKED by profile: ${call.name} (risk class denied)`,
        userHint: USER_HINTS.policy,
      });
    }

    if (decisionRequiresPrompt(decision)) {
      const card = approvalCardText({ toolName: call.name, args: call.args, sessionId: ctx.sessionId, destructive, line: ctx.approval.context || "" });
      const approved = await d.getApprovalManager().requestApproval({
        toolName: call.name,
        toolCallId: call.id,
        sessionId: ctx.sessionId,
        context: card.context,
        ...(card.preview ? { preview: card.preview } : {}),
        args: call.args,
        alwaysAsk: !!destructive,
        opId: ctx.opId,
        consent: consentOfRisk(destructive ? "destructive" : classifyToolRisk(call.name)), callContext: ctx.callContext,
        emit: ctx.approval.onEvent,
      });
      if (!approved) {
        throw new ToolBlocked({
          stage: "approval",
          reason: `User declined (or did not confirm) ${call.name}. Do NOT re-issue this exact call â€” an identical retry is auto-declined this turn. Move on or report what you couldn't complete.`,
          recovery: `The user did not approve this action. Re-issuing the same call will not prompt again. Skip it and continue, or tell the user what you need them to approve.`,
          userHint: USER_HINTS.policy,
        });
      }
    }
  }
}

/** Unified policy evaluation: one pass over the rule packs. A pack's refusal or
 *  card throws ToolBlocked, its approval-required disposition carrying the
 *  consent the card asks for. */
async function applyRulePacks(call: ToolCallShape, ctx: PreDispatchCtx, d: ResolvedPreDispatchDeps): Promise<void> {
  const packs: RulePack[] = [
    d.makeSpendCapPack(),
    makeSecurityLayerPack(ctx.security),
    makeDefaultPolicyPack(ctx.toolPolicy ?? installedToolPolicy()),
    makeThreatEnginePack(ctx.threatEngine),
    d.makeEgressRefutationPack(),
  ];
  const decision = await evaluatePolicy(
    { id: call.id, name: call.name, args: call.args },
    packs,
    { sessionId: ctx.sessionId, callContext: ctx.callContext },
  );
  if (!decision.allowed) {
    throw new ToolBlocked({
      stage: PACK_TO_STAGE[decision.deniedBy.packId] ?? "tool-policy",
      disposition: decision.disposition,
      reason: decision.reason,
      recovery: decision.recovery,
      userHint: decision.userHint,
      ...(decision.action ? { action: decision.action } : {}),
      ...(decision.consent ? { consent: decision.consent } : {}),
    });
  }
}
