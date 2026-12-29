// Policy phase, in order: tool lookup, arg repair + schema validation, the
// peer loop gate, ARI kernel, session policy, worktree path rewrite, pre-dispatch chain (security/
// rbac/tool-policy), egress aggregate, own-server change, private-content,
// control-file and MCP-secret approval, PreToolUse hook, learned-protocol envelope, circuit breaker, rate
// limit. Pre-dispatch and unknown-tool failures return BLOCK (audit still
// runs); every other policy failure terminates the call outright.

import { USER_HINTS, blockActionMetadata, type BlockLayer, type ToolResult } from "../types.js";
import { ariEvaluate, ariObserve, isAriActive, shouldGateInKernel, shouldObserveInKernel } from "../ari-kernel/index.js";
import { checkSessionPolicy } from "../session/policy.js";
import { getKernelTaintSources } from "../data-lineage/index.js";
import { anchorsShellAtCwd, hasCapability, pathSpecsForCall } from "../tool-registry.js";
import { taintedShellBlockReason, knownSecretShellBlock, blockedSelfVerifyGuidance, runShellAvailable, SHELL_TAINT_DENY_SOURCES } from "./shell-block-guidance.js";
import { wordsForSecrets } from "./pasted-secret-gate.js";
import { getHookEngine } from "../hooks/hook-engine.js";
import { checkCircuit, circuitArgsSig } from "../circuit-breaker.js";
import { withoutEvidenceJson } from "../memory/evidence-args.js";
import { checkToolRateLimit } from "./rate-limiter.js";
import { logRetry } from "../retry-telemetry.js";
import { assertToolCallAllowed } from "./pre-dispatch.js";
import { securityDenyRecovery } from "../tool-policy/packs/security-layer-pack.js";
import { ToolBlocked } from "./errors.js";
import { addAsk, ruleAskKind } from "./standing-asks.js";
import { STAGE_RECOVERY } from "./stage-recovery.js";
import { terminate, CONTINUE, BLOCK, type Phase, type PhaseOutcome, type ToolCallContext } from "./context.js";
import { restrictedCallGate } from "./restricted-call-gate.js";
import { egressAggregateGate, type EgressBlocker } from "./egress-gates.js";
import { askUserGates } from "./ask-user-gates.js";
import { ownServerChangeGate } from "./own-server-change-gate.js";
import { runningBuildGate } from "./running-build-gate.js";
import { appChangeGate } from "./app-change-gate.js";
import { heldSecretWriteGate } from "./held-secret-write-gate.js";
import { recordUserGiven } from "../security/secrets/index.js";
import { peerLoopGate } from "./peer-loop-gate.js";
import { outboundIsTaintFree, withoutUntrustedContent } from "./taint-scope.js";
import { kernelDenyBlocker, kernelDenyResult } from "./kernel-block.js";
import { rewritePathForWorktree, searchOutsideWorktree } from "./worktree-paths.js";
import { blocked, tryLater } from "../tools/result-helpers.js";
import { ownedLoopbackPortsCurrent } from "../tools/owned-listeners.js";

export { egressGuardGate, dataLineageGate, canaryEgressGate } from "./egress-gates.js";
// Tool lookup + arg validation live in arg-validation.ts;
// re-exported so the corrections tests keep their enforce-policy imports.
export { formatUnknownToolCorrection, collectArgViolations } from "./arg-validation.js";
import { lookupTool, validateArgs } from "./arg-validation.js";
// ARI action derivation lives in its own module, ari-action-map.ts;
// re-exported here so resolve-tool.ts + the ari-action-map / td11 tests keep
// their `from "./enforce-policy.js"` imports.
export { ARI_ACTION_MAP, deriveAriAction } from "./ari-action-map.js";
import { deriveAriAction } from "./ari-action-map.js";
import { learnedProtocolEnvelopeGate } from "./learned-protocol-envelope.js";
import { isInternalArgKey, withoutInternalArgs } from "./internal-args.js";
import { noteCallWords } from "./approval-context.js";

// Side-effect-free "what-else-would-block" probe of the gates a kernel-denied
// egress request would traverse NEXT in the pre-dispatch chain, so their
// verdicts join the same aggregate (SC-10). Only the SECURITY layer is probed:
// SecurityLayer.evaluate is a pure decision function. The threat-engine pack is
// deliberately NOT probed here: it asks the owner rather than blocks, and
// restrictedCallGate asks it once these gates let the call through. The data-lineage /
// canary / egress-guard cohort is probed by egressAggregateGate itself.
// Exported for the cross-seam drift test (security-block-message.test.ts):
// this blocker's recovery must render from the SAME canonical builder the
// security-layer pack uses.
export function probeUpstreamEgressBlockers(ctx: ToolCallContext): EgressBlocker[] {
  const out: EgressBlocker[] = [];
  const sec = ctx.security?.evaluate({
    toolName: ctx.tc.name,
    args: ctx.args,
    sessionId: ctx.sessionId || "default",
    callContext: ctx.callContext,
  });
  if (sec && !sec.allowed) {
    out.push({
      layer: "security",
      label: "security",
      reason: sec.reason,
      recovery: securityDenyRecovery(),
      userHint: sec.userHint ?? USER_HINTS.policy,
      ...(sec.action ? { action: sec.action } : {}),
    });
  }
  return out;
}

async function ariKernelGate(ctx: ToolCallContext): Promise<PhaseOutcome> {
  const { tc, args, sessionId } = ctx;
  const ariScopeId = ctx.operationId ?? ctx.runId;
  if (shouldGateInKernel(tc.name)) {
    // Every gated tool goes through the single ARI decision. ariEvaluate
    // fail-closes when the kernel is required but inactive (firewall === null
    // && ariRequired), so an ARI that failed to start can't silently leave
    // gated I/O ungated — it blocks. Guarding this branch on isAriActive()
    // (as it once did) made that fail-closed path unreachable: an inactive
    // kernel skipped the gate entirely.
    // Feed the live session's taint (recorded by data-lineage when a
    // sensitive/web/rag read occurred) into the kernel as the 4th arg, so the
    // kernel's behavioral deny-tainted-shell / deny-tainted-http rules actually
    // fire. Without this the kernel always saw empty taint and those rules were
    // dead code. The MODEL can't supply taint — it comes from the trusted
    // runtime tracker keyed off the session id.
    const taintLabels = getKernelTaintSources(sessionId || "default");
    // A registered known secret value on a shell command line is refused
    // regardless of taint (shell-block-guidance.ts): the command line is the
    // one egress channel the outbound scan does not cover.
    // A value the user wrote in their own messages may be used (shell-block-guidance.ts).
    const knownSecretBlock = knownSecretShellBlock(tc.name, args, wordsForSecrets(ctx));
    if (knownSecretBlock) return terminate(ctx, { rendered: "model", result: knownSecretBlock, allowed: false });
    // Tainted-shell PAYLOAD-EVIDENCE pre-gate (chunk L). LAX owns the tainted-shell
    // decision — it front-runs the kernel's PURELY-TEMPORAL deny-tainted-shell. The
    // gate now denies a shell command ONLY when the command text carries the
    // tainted/secret bytes (see taintedShellBlockReason); a benign command after a
    // web read (npm test, pytest) is ALLOWED. This kills the false-positive class
    // that bricked benchmark runs — "web read then any shell" is no longer exfil.
    let kernelTaintLabels = taintLabels;
    if (hasCapability(tc.name, "shell") && taintLabels.some((s) => SHELL_TAINT_DENY_SOURCES.has(s))) {
      const shellTaintBlock = taintedShellBlockReason(tc.name, taintLabels, sessionId || "default", args);
      if (shellTaintBlock) {
        // Payload evidence present → deny HERE, BEFORE ariEvaluate, so the kernel
        // never observes the taint+shell event and quarantines the run (a
        // quarantine also blocks file WRITES for the rest of the op). Envelope (not
        // raw) so the block carries layer metadata: the chat UI keys its
        // declassify-and-retry action off layer === "tainted-shell".
        return terminate(ctx, {
          rendered: "model",
          result: {
            content: shellTaintBlock,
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
      // CLEARED (no payload evidence). Strip the untrusted-content taint from the
      // labels handed to the kernel for THIS shell call: the LAX gate is the
      // authoritative tainted-shell adjudicator, so feeding web/rag/email taint to
      // ariEvaluate would let the kernel's temporal deny-tainted-shell policy +
      // web_taint_sensitive_probe rule RE-deny and quarantine the exact benign
      // command the payload gate just cleared — the whole-run brick this chunk
      // removes. The kernel still enforces grants / approve-shell / everything
      // non-taint on the shell call; genuine exfil (secret bytes in the command)
      // was already terminated above and never reaches here.
      kernelTaintLabels = taintLabels.filter((s) => !SHELL_TAINT_DENY_SOURCES.has(s));
    }
    // The same adjudication for every other outbound write (browser, http,
    // email, messaging, calendar, typed input). The kernel's taint policies
    // deny on the labels it is handed, so outboundIsTaintFree answers the
    // question the kernel cannot — do THESE bytes come from the tainted source
    // — and only a payload proven clean (and fully fingerprinted) clears. A
    // write that does carry tainted bytes keeps its labels and is denied below,
    // then reported by the egress aggregate with the declassify card.
    const sid = sessionId || "default";
    if (outboundIsTaintFree(sid, tc.name, args, kernelTaintLabels)) {
      kernelTaintLabels = withoutUntrustedContent(kernelTaintLabels);
    }
    const ariResult = await ariEvaluate(tc.name, deriveAriAction(tc.name, args), args, kernelTaintLabels, ariScopeId);
    if (!ariResult.allowed) {
      // SC-10: an egress-class tool denied at the KERNEL (e.g. TD-11 derives a
      // tainted POST → action="post" → deny-tainted-http-write) must not
      // short-circuit with ONLY the kernel reason and leave the model chasing
      // one blocker per turn (fix the taint → retry → hit the host-allowlist →
      // …). Aggregate the kernel verdict with the downstream egress blockers it
      // would ALSO hit — security layer + data-lineage + canary + egress-guard —
      // probed side-effect-free, into ONE response tagged per authoritative
      // layer. Enforcement is unchanged (still blocks); only the reported reason
      // becomes the aggregate. The blocker's shape — whether it is clearable,
      // which rule fired — is decided in kernel-block.ts from the verdict and
      // the labels the kernel was actually handed.
      if (hasCapability(tc.name, "egress")) {
        return egressAggregateGate(ctx, [kernelDenyBlocker(ariResult, kernelTaintLabels), ...probeUpstreamEgressBlockers(ctx)]);
      }
      return terminate(ctx, { rendered: "model", result: kernelDenyResult(ariResult, kernelTaintLabels), allowed: false });
    }
  } else if (isAriActive() && shouldObserveInKernel(tc.name)) {
    // Audit-only path for internal-class tools — never blocks.
    ariObserve(tc.name, "internal", args, { sessionId, scopeId: ariScopeId });
  }
  return CONTINUE;
}

function sessionPolicyGate(ctx: ToolCallContext): PhaseOutcome {
  const block = checkSessionPolicy(ctx.sessionId || "default", ctx.tc.name, ctx.args);
  if (block) {
    const recovery = "Do this with a tool the session allows, or tell the user it needs this tool enabled for the session.";
    return terminate(ctx, { rendered: "model", result: blocked(block, { layer: "session-policy", userHint: USER_HINTS.policy, recovery }), allowed: false });
  }
  return CONTINUE;
}

// Worktree enforcement: rewrite paths BEFORE the security pre-dispatch
// chain so security evaluates the actual path.
// The session's worktree fence names its worktree whatever the session id and
// in a forked worker too, where the in-process worktree registry is empty.
async function rewriteWorktreePaths(ctx: ToolCallContext): Promise<PhaseOutcome> {
  const { tc, args, sessionId } = ctx;
  if (!sessionId) return CONTINUE;
  try {
    // A files-only fence (the chunk skeptic's probe folder) bounds where file
    // tools write; it is not where the run works, so paths stay anchored at the
    // session's work root. Anchored at the fence, the skeptic's reads of
    // src/… opened .skeptic/src/… (label-check, 2026-11-23).
    const fence = ctx.security.fenceOf(sessionId);
    let wtPath = fence?.filesOnly ? undefined : fence?.worktree;
    let repoRoot = fence?.repoRoot;
    if (!wtPath && sessionId.startsWith("agent-")) {
      const { getWorktreePath, getWorktreeRepoRoot } = await import("../agency/worktree.js");
      wtPath = getWorktreePath(sessionId.slice(6));
      repoRoot = getWorktreeRepoRoot(sessionId.slice(6));
    }
    if (!wtPath) return CONTINUE;
    // Every path the call opens, by its declared arg (a list-valued arg is
    // gated per element and left as written).
    for (const spec of pathSpecsForCall(tc.name, args)) {
      if (spec.json || spec.each) continue;
      const raw = args[spec.arg];
      if (raw === undefined && !spec.searchRoot) continue;
      const path = rewritePathForWorktree(raw === undefined ? undefined : String(raw), wtPath, spec.searchRoot, repoRoot);
      if (path === null) return terminate(ctx, { rendered: "model", result: searchOutsideWorktree(String(raw), wtPath), allowed: false });
      args[spec.arg] = path;
    }
    if (anchorsShellAtCwd(tc.name)) args._cwd = wtPath;
  } catch { /* worktree module not available */ }
  return CONTINUE;
}

// Pre-dispatch chain blocks set ctx.result and return BLOCK. Audit still
// runs (so the block message can be re-examined by threat engine + hooks).
async function runPreDispatch(ctx: ToolCallContext): Promise<PhaseOutcome> {
  const { tc, args, sessionId, callContext, security, rbac, callerRole, toolPolicy, operationId } = ctx;
  try {
    await assertToolCallAllowed(
      { id: tc.id, name: tc.name, args },
      {
        sessionId: sessionId || "default",
        callContext,
        // Keys the per-op instruction-ledger prohibition gate; undefined for
        // non-op dispatches, which keeps that gate fail-open.
        opId: operationId,
        skipSessionPolicy: true,
        security,
        rbac: rbac && callerRole ? { manager: rbac, role: callerRole } : undefined,
        toolPolicy,
      },
    );
  } catch (e) {
    if (!(e instanceof ToolBlocked)) throw e;
    if (e.disposition === "approval-required") {
      addAsk(ctx, ruleAskKind(e.consent), e.reason);
      return CONTINUE;
    }
    const layerMap: Record<typeof e.stage, BlockLayer> = {
      "session-policy": "session-policy",
      "security": "security",
      "rbac": "rbac",
      "tool-policy": "tool-policy",
      "threat": "threat",
      "arikernel": "arikernel",
      "approval": "approval",
    };
    // A blocked verify-shaped shell command (running the project's build/type-check
    // on source) gets accurate guidance instead of the generic "find a safer way"
    // recovery, which otherwise sends the model hunting a nonexistent executor. The
    // orchestrator build-verify gate covers it — see build-verify.ts. But when a
    // worker run's shell IS available to it (worktree isolation + effective OS
    // containment), the block was NOT "this run can't run shell" — so the
    // redirect would misinform; suppress it and let the real block reason stand
    // (chunk K). delegatedShellContained is the SAME AND the security layer's
    // delegated-shell gate enforces. A chat's shell is always its own, so a
    // refusal there is about the command (a `sed -i` chained before `npx tsc`),
    // never about the shell: it keeps its real recovery too.
    const shellAvailable = runShellAvailable(ctx.callContext, () => !!ctx.security?.delegatedShellContained(ctx.sessionId));
    const selfVerify = blockedSelfVerifyGuidance(ctx.tc.name, ctx.args, shellAvailable);
    ctx.allowed = false;
    ctx.result = {
      content: e.message,
      isError: true,
      status: "blocked",
      metadata: {
        layer: layerMap[e.stage],
        recovery: selfVerify?.recovery ?? e.recovery ?? STAGE_RECOVERY[e.stage],
        userHint: selfVerify?.userHint ?? e.userHint,
        // The chat renders the user's way out off these, never off the text.
        ...(e.action ? blockActionMetadata(e.action) : {}),
        ...(e.tryLater ? { tryLater: e.tryLater } : {}),
      },
    };
    return BLOCK;
  }
  return CONTINUE;
}

async function preToolUseHook(ctx: ToolCallContext): Promise<PhaseOutcome> {
  const { tc, args, sessionId, callContext } = ctx;
  const hookEngine = getHookEngine();
  if (!hookEngine.hasHooks) return CONTINUE;
  const preHook = await hookEngine.fire({ event: "PreToolUse", toolName: tc.name, toolArgs: args, sessionId, callContext });
  if (preHook.continue) {
    // A hook rewrote the args. Stash the rewrite — enforcePolicyPhase applies
    // it and re-runs the full security + validation chain on the NEW args, so
    // a rewrite can never smuggle a payload past a gate that only saw the
    // original call.
    if (preHook.rewriteArgs) ctx.hookRewrittenArgs = preHook.rewriteArgs;
    return CONTINUE;
  }
  const result: ToolResult = {
    content: `BLOCKED by hook: ${preHook.reason || "PreToolUse hook returned false"}`,
    isError: true,
    status: "blocked",
    metadata: { layer: "hook", recovery: "A user-configured hook blocked this call. Check ~/.lax/hooks.json or proceed without the gated action.", userHint: USER_HINTS.policy },
  };
  return terminate(ctx, { rendered: "model", result, allowed: false });
}

function circuitBreakerGate(ctx: ToolCallContext): PhaseOutcome {
  const { tc, sessionId } = ctx;
  const circuit = checkCircuit(sessionId, tc.name, circuitArgsSig(withoutEvidenceJson(tc.name, tc.arguments)));
  if (circuit.allowed) return CONTINUE;
  const result: ToolResult = {
    content: `BLOCKED by circuit breaker: ${circuit.reason}`,
    isError: true,
    status: "blocked",
    metadata: { layer: "circuit-breaker", recovery: "This exact call (these arguments) failed repeatedly in this session. The tool itself is not blocked: change the arguments (a different path, command or target), or wait for the cooldown the reason names before repeating it.", userHint: circuit.userHint ?? USER_HINTS.retryExhausted },
  };
  const when = `This same call failed several times in a row just now. Try again in ${inWords(circuit.retryInMs ?? 0)}.`;
  return terminate(ctx, { rendered: "model", result: tryLater(result, when), allowed: false });
}

const inWords = (ms: number): string => (ms > 90_000 ? `${Math.ceil(ms / 60_000)} minutes` : `${Math.max(1, Math.ceil(ms / 1000))} seconds`);

function rateLimitGate(ctx: ToolCallContext): PhaseOutcome {
  const { tc, sessionId } = ctx;
  const rate = checkToolRateLimit(tc.name, sessionId);
  if (rate.allowed) {
    // A warn/throttle limit that's OVER its cap still allows the call, but the
    // warning must not be silently dropped (as it was — downgraded to a bare
    // allow): surface the reset-bearing reason so the model can self-throttle
    // instead of hammering the limit blind.
    if (rate.action !== "allow" && rate.reason) {
      ctx.onEvent?.({ type: "tool_progress", toolName: tc.name, toolCallId: tc.id, message: `Rate-limit ${rate.action}: ${rate.reason}` });
    }
    return CONTINUE;
  }
  const resetSec = Math.ceil(Math.max(0, rate.resetInMs) / 1000);
  const result: ToolResult = {
    content: `BLOCKED by rate limit: ${rate.reason}`,
    isError: true,
    status: "blocked",
    metadata: { layer: "rate-limit", recovery: `Per-tool rate limit hit — resets in ${resetSec}s. Wait for the reset window or pivot to another approach / batch fewer calls; immediate retries will keep being denied until then.`, userHint: rate.userHint ?? USER_HINTS.retryExhausted },
  };
  const when = `LAX makes only so many calls of one kind at a time, and this run reached that. Try again in ${inWords(rate.resetInMs)}.`;
  return terminate(ctx, { rendered: "model", result: tryLater(result, when), allowed: false });
}

/** Every gate that must judge the FINAL args, in order. Split out of
 *  enforcePolicyPhase so a PreToolUse hook rewrite can be re-screened by the
 *  exact same chain it already passed with the original args. The gates are
 *  evaluations (no committing side effects), so a second pass is safe; the
 *  counting gates (circuit breaker, rate limit) stay outside and run once. */
async function securityAndValidationGates(ctx: ToolCallContext): Promise<PhaseOutcome> {
  // What the user typed in this chat is theirs to use, in a request as on a
  // command line, and in what either sends (security/secrets/user-given.ts).
  recordUserGiven(ctx.sessionId ?? "", wordsForSecrets(ctx));
  // FIRST, before any gate judges the call: a name that isn't a tool is not a
  // policy question, it's a typo. The kernel used to see it first and
  // fail-closed, because an unmapped name is indistinguishable there from a
  // real tool someone forgot to classify — so a hallucinated `switch_tab`
  // (an ACTION of `browser`, never a tool) was answered with "not in
  // TOOL_CLASS_MAP — classify it in src/ari-kernel/tool-class-map.ts". The
  // model read that as a broken engine and disowned work it had actually done;
  // so did the engineer who later read the session. lookupTool's corrective —
  // the exact names this op can call — existed the whole time and could never
  // be reached.
  //
  // This loosens nothing. A name absent from the op's toolMap is refused
  // either way and nothing executes; a REAL tool missing its kernel class
  // still passes lookupTool and still fail-closes at the kernel below.
  let outcome = lookupTool(ctx);
  if (outcome.kind !== "continue") return outcome;
  // Then settle the args the tool will run with, before any gate below reads them.
  // Repair renames keys and coercion changes values; judged before them, a
  // path under a template-marker key passed every path gate as no path at
  // all, then became `path` and was written. Hook rewrites re-enter here.
  outcome = await validateArgs(ctx);
  if (outcome.kind !== "continue") return outcome;
  // A request to another Agent X in work someone else started is refused
  // before any gate could put it to the owner on a card.
  outcome = peerLoopGate(ctx);
  if (outcome.kind !== "continue") return outcome;

  // The security layer's decisions below read, synchronously, the loopback
  // ports the agent's own servers hold. Reading them is an OS query of about
  // two seconds on Windows: done here it waits without freezing the server.
  await ownedLoopbackPortsCurrent();
  outcome = await ariKernelGate(ctx);
  if (outcome.kind !== "continue") return outcome;
  outcome = sessionPolicyGate(ctx);
  if (outcome.kind !== "continue") return outcome;
  outcome = await rewriteWorktreePaths(ctx);
  if (outcome.kind !== "continue") return outcome;
  // A change to the app itself in this process is the owner's to ask for;
  // decided before pre-dispatch, whose gates raise cards.
  outcome = appChangeGate(ctx);
  if (outcome.kind !== "continue") return outcome;
  // A stored secret goes in no file, whichever tool would write it.
  outcome = heldSecretWriteGate(ctx);
  if (outcome.kind !== "continue") return outcome;

  outcome = await runPreDispatch(ctx);
  if (outcome.kind !== "continue") return outcome;
  // SC-10: the data-lineage + canary + egress-guard cohort is enforced as one
  // aggregated gate — a payload denied by more than one of them reports every
  // blocker together instead of one-per-turn. (When the KERNEL denied an egress
  // tool upstream, ariKernelGate already ran this aggregate with the kernel
  // verdict prepended and short-circuited before here.)
  outcome = egressAggregateGate(ctx);
  if (outcome.kind !== "continue") return outcome;
  // In a chat restricted after a leak, a covered call asks the owner, or is
  // refused for what it carries.
  outcome = await restrictedCallGate(ctx);
  if (outcome.kind !== "continue") return outcome;
  // A change to this app's own server is decided by who asked for it.
  outcome = await ownServerChangeGate(ctx);
  if (outcome.kind !== "continue") return outcome;
  // A write into a project whose build is running is the build's to make.
  outcome = await runningBuildGate(ctx);
  if (outcome.kind !== "continue") return outcome;
  // Calls put to the user rather than refused (ask-user-gates.ts).
  await askUserGates(ctx);
  return CONTINUE;
}

export const enforcePolicyPhase: Phase = async (ctx) => {
  let outcome = await securityAndValidationGates(ctx);
  if (outcome.kind !== "continue") return outcome;

  outcome = await preToolUseHook(ctx);
  if (outcome.kind !== "continue") return outcome;
  if (ctx.hookRewrittenArgs) {
    // A rewrite replaces the model's arguments and nothing else: the stamps
    // the dispatch pipeline put on the call (_sessionId, _cwd, …) stay as they
    // were, and a `_` key a hook adds is dropped like one the model sent.
    const stamps = Object.fromEntries(Object.entries(ctx.args).filter(([k]) => isInternalArgKey(k)));
    ctx.args = { ...stamps, ...withoutInternalArgs(ctx.hookRewrittenArgs) };
    ctx.hookRewrittenArgs = undefined;
    // The card's line was built from the arguments the hook replaced.
    noteCallWords(ctx, ctx.tool);
    // Hooks are NOT re-fired on the second pass (the rewrite came from them;
    // re-firing would loop), but every security/validation gate re-judges the
    // rewritten args from scratch.
    outcome = await securityAndValidationGates(ctx);
    if (outcome.kind !== "continue") return outcome;
  }

  outcome = await learnedProtocolEnvelopeGate(ctx);
  if (outcome.kind !== "continue") return outcome;

  outcome = circuitBreakerGate(ctx);
  if (outcome.kind !== "continue") return outcome;
  return rateLimitGate(ctx);
};
