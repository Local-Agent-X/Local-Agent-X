// Tool-call orchestrator. Composes the phase chain
// (resolve → policy → approval → sandbox → audit) and provides the parallel
// batcher, `executeToolCalls` — the one entry every model-issued call takes
// (chat-tool-dispatcher, the MCP bridge, the approved-call re-dispatch).

import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { ToolDefinition, ToolResult, ServerEvent } from "../types.js";
import type { SecurityLayer } from "../security/index.js";
import type { ToolPolicy } from "../tool-policy/index.js";
import type { ThreatEngine } from "../threat/threat-engine.js";
import type { RBACManager, Role } from "../rbac.js";
import { createContext, type CallContext, type ToolCallContext } from "./context.js";
import { resolvePhase } from "./resolve-tool.js";
import { enforcePolicyPhase } from "./enforce-policy.js";
import { dedupCheckPhase, dedupRecordPhase } from "./dedup-check.js";
import { requireApprovalPhase } from "./require-approval.js";
import { attachCommitReviewNote, commitReviewPhase } from "./commit-review-gate.js";
import { announceNoticedDeletes, preauthorizeUnnamedDeletes } from "./unnamed-delete-preauth.js";
import { captureRollbackPhase, recordFileChanges } from "./capture-rollback.js";
import { emitTraceStartPhase, emitTraceCompletePhase } from "./emit-trace.js";
import { runSandboxedPhase } from "./run-sandboxed.js";
import { announcePublishReview, attachPublishReviewNote } from "./publish-review-gate.js";
import { settlePublishFollowUps } from "./publish-follow-ups-settle.js";
import { auditPhase } from "./audit-tool-call.js";
import { recordCall } from "./call-audit.js";
import { attachStepPlan } from "./step-advance-carry.js";
import { hasCapability, pathSpecsForCall } from "../tool-registry.js";
import { createLogger } from "../logger.js";
import { runForSession } from "../session/private-session.js";
import { bargeIn } from "../drive-mode/barge-in.js";
import { beginStep, notBegun, type Step } from "./cut-short.js";
import {
  heapRefusalResult, isHeapGuardExempt, maxParallelToolBatch, newHeapGuardTurn, sampleHeapPressure, shouldRefuseToolCall,
  type HeapGuardTurn, type HeapPressure,
} from "./heap-guard.js";

const logger = createLogger("tool-execution");

// One heap sample shared by every call in a parallel (sub-)batch, plus that
// turn's warn latch. The serial lane (one call per batch) samples per call —
// v8.getHeapStatistics is ~0.5 µs, immaterial.
interface HeapGuard { pressure: HeapPressure; turn: HeapGuardTurn }

// Refuse to START a call when the heap is at the guard ratio (heap-guard.ts).
// Sits after resolve (tool_start already emitted, args parsed) and before the
// policy chain, so a refused call does none of the policy/approval/sandbox work
// and nothing executes — read-only tools included; a glob was the last straw in
// the 2026-08-30 OOM. Control/terminal tools are exempt (their results are
// bytes, and a refused ask_user could not end the turn). Mirrors the
// pre-dispatch BLOCK shape (ctx.result set, no msg pushed) so the trailing
// auditPhase renders the envelope, emits ONE tool_end, and records
// status=blocked — exactly like a policy block. The warn is rate-limited to
// one per turn; the refusal is not.
function refuseUnderHeapPressure(ctx: ToolCallContext, heap: HeapGuard): boolean {
  if (isHeapGuardExempt(ctx.tc.name)) return false;
  if (!shouldRefuseToolCall(heap.pressure.ratio)) return false;
  ctx.allowed = false;
  ctx.result = heapRefusalResult(heap.pressure);
  if (!heap.turn.warned) {
    heap.turn.warned = true;
    const { usedMb, limitMb, ratio } = heap.pressure;
    logger.warn(`[heap-guard] refusing tool calls this turn: heap ${usedMb}/${limitMb} MB (${Math.round(ratio * 100)}%) — first refused: ${ctx.tc.name}`);
  }
  return true;
}

async function executeSingleTool(
  tc: { id: string; name: string; arguments: string },
  toolMap: Map<string, ToolDefinition>,
  security: SecurityLayer,
  toolPolicy?: ToolPolicy,
  threatEngine?: ThreatEngine,
  rbac?: RBACManager,
  callerRole?: Role,
  sessionId?: string,
  onEvent?: (event: ServerEvent) => void,
  signal?: AbortSignal,
  priorMessages?: ChatCompletionMessageParam[],
  runId?: string,
  operationId?: string,
  callContext: CallContext = "api",
  // One shared sample + turn per (sub-)batch, from the batcher; a caller
  // without one samples per call.
  heap: HeapGuard = { pressure: sampleHeapPressure(), turn: newHeapGuardTurn() },
  step?: Step,
): Promise<ChatCompletionMessageParam[]> {
  const ctx = createContext({ tc, toolMap, security, toolPolicy, threatEngine, rbac, callerRole, sessionId, runId, operationId, callContext, onEvent, signal, priorMessages });
  ctx.step = step;
  // Around every way out of the pipeline, a throw included, so no phase or gate
  // has to remember to put its call on record.
  try { return await runPhases(ctx, heap); } finally { recordCall(ctx); }
}

async function runPhases(ctx: ToolCallContext, heap: HeapGuard): Promise<ChatCompletionMessageParam[]> {
  if ((await resolvePhase(ctx)).kind === "halt") return ctx.msgs;

  // Its step ended before it (cut-short.ts): it is not begun, and asks nothing.
  const unbegun = notBegun(ctx);
  if (unbegun) {
    ctx.allowed = false;
    ctx.result = unbegun;
    await auditPhase(ctx);
    return ctx.msgs;
  }

  if (refuseUnderHeapPressure(ctx, heap)) {
    await auditPhase(ctx);
    return ctx.msgs;
  }

  const policy = await enforcePolicyPhase(ctx);
  if (policy.kind === "halt") return ctx.msgs;

  // policy === "block" means the pre-dispatch chain or unknown-tool fired:
  // skip approval + execute, but fall through to audit so the threat engine +
  // hooks see the block and render its message.
  if (policy.kind === "continue" && ctx.tool) {
    // Dedup check sits between policy and approval: policy denials still
    // win (a previously-allowed call doesn't grant future immunity), but
    // a same-args repeat short-circuits before we re-prompt the user for
    // approval or re-execute side effects. See dedup-cache.ts header for
    // the class of bugs this catches (MCP-loop dupes from Anthropic CLI's
    // multi-step tool use). On a dedup hit the phase sets ctx.result and
    // halts WITHOUT emitting; the trailing auditPhase here is the single
    // emitter of the tool msg + tool_end (threat + hooks still observe
    // the reused result, and the model never sees two tool messages under
    // one tool_call_id).
    if ((await dedupCheckPhase(ctx)).kind === "halt") {
      attachStepPlan(ctx);
      await auditPhase(ctx);
      return ctx.msgs;
    }
    if ((await commitReviewPhase(ctx)).kind === "halt") return ctx.msgs;
    if ((await requireApprovalPhase(ctx)).kind === "halt") return ctx.msgs;
    await captureRollbackPhase(ctx);
    await emitTraceStartPhase(ctx);
    await runSandboxedPhase(ctx);
    recordFileChanges(ctx);
    attachPublishReviewNote(ctx);
    attachCommitReviewNote(ctx);
    announcePublishReview(ctx);
    await settlePublishFollowUps(ctx);
    await emitTraceCompletePhase(ctx);
    // Record the successful execution AFTER sandbox so a subsequent
    // identical call within the TTL window short-circuits in
    // dedupCheckPhase above. No-op if scope is absent or result errored.
    await dedupRecordPhase(ctx);
  }

  attachStepPlan(ctx);
  await auditPhase(ctx);
  return ctx.msgs;
}

// Read-only tools are implicitly safe to parallelize (they never mutate
// state). Adjacent parallel-safe tools are batched together; the original
// call order is preserved.
function isParallelSafe(t: ToolDefinition | undefined): boolean {
  if (!t) return false;
  return Boolean(t.readOnly) || Boolean(t.concurrencySafe);
}

// Gate-atomicity guard (R4-09): an egress-capability tool and a sensitive-read
// / path-reading tool must NEVER share one Promise.all batch (one sessionId,
// concurrent). If they did, the egress tool's taint check (policy phase) could
// race the sensitive read's taint floor-set (sandbox phase) and observe an
// empty floor — letting `[read('~/.ssh/id_rsa'), web_search(...)]` exfiltrate.
// Splitting the two classes into separate sequential batches preserves call
// order, so the read completes (and taints) before the egress tool runs.
//
// "Path-reading" is any tool that reads at a declared path argument (its policy
// pathArgs), whether or not it carries the sensitive-read class, because a read
// of a sensitive PATH taints from args in the sandbox phase regardless of the
// tool's class — so it, too, must not co-batch with an egress tool.
function isEgressClass(name: string): boolean {
  return hasCapability(name, "egress");
}
function isReadClass(name: string): boolean {
  return hasCapability(name, "sensitive-read") || pathSpecsForCall(name).some((spec) => spec.action === "read");
}

// Can `candidate` join a parallel batch that already contains `members`
// without putting the egress class and the sensitive-read/path class in the
// same concurrent batch? The two classes are mutually exclusive within a batch.
function isBatchCompatible(candidate: string, members: Array<{ name: string }>): boolean {
  const candEgress = isEgressClass(candidate);
  const candRead = isReadClass(candidate);
  if (!candEgress && !candRead) return true;
  for (const m of members) {
    if (candEgress && isReadClass(m.name)) return false;
    if (candRead && isEgressClass(m.name)) return false;
  }
  return true;
}

export async function executeToolCalls(
  toolCalls: Array<{ id: string; name: string; arguments: string }>,
  toolMap: Map<string, ToolDefinition>,
  security: SecurityLayer,
  toolPolicy?: ToolPolicy,
  threatEngine?: ThreatEngine,
  rbac?: RBACManager,
  callerRole?: Role,
  sessionId?: string,
  onEvent?: (event: ServerEvent) => void,
  signal?: AbortSignal,
  priorMessages?: ChatCompletionMessageParam[],
  runId?: string,
  operationId?: string,
  callContext: CallContext = "api",
  /** The model driving this dispatch, when the caller knows it. Decides
   *  whether the un-named delete floor applies (profile tier B/C). */
  modelId?: string,
): Promise<ChatCompletionMessageParam[]> {
  const results: ChatCompletionMessageParam[] = [];
  // ONE card for every delete in this turn whose target the user did not
  // name, asked before anything dispatches; each call collects its answer in
  // requireApprovalPhase. No-op for unattended runs, tier-A and unprofiled
  // models, and turns with no such delete. See unnamed-delete-gate.ts.
  const noticed = await preauthorizeUnnamedDeletes({ toolCalls, toolMap, priorMessages, modelId, callContext, sessionId, operationId, onEvent });
  const turn = newHeapGuardTurn();
  const width = maxParallelToolBatch();
  // A Handler mode turn's batch stops when the user speaks (drive-mode/barge-in.ts).
  const barge = bargeIn(sessionId, signal);
  // Send now, and a command that moves to the background, end the step (cut-short.ts).
  const step = beginStep(sessionId, operationId);
  signal = barge.signal;
  /** Whether nothing more runs. The calls the user's words came before go on to
   *  be told so, one by one: one that ran before a restart has its result. */
  const over = (): boolean => {
    if (!barge.heard()) return signal?.aborted === true;
    step.ended ??= "spoke";
    return false;
  };

  // Run one (sub-)batch concurrently under a single heap sample. Results come
  // back in `calls` order (Promise.all), so pushing each sub-batch's flattened
  // messages in sequence keeps every result 1:1 with the original call order
  // — chat-tool-dispatcher's groupMessagesByCall relies on that contiguity.
  const runBatch = (calls: typeof toolCalls): Promise<ChatCompletionMessageParam[][]> => {
    const heap: HeapGuard = { pressure: sampleHeapPressure(), turn };
    return Promise.all(
      // Run as its chat's work, whichever door the call came through (the loop,
      // the MCP bridge, a call the owner approved later): a tool may ask a model
      // something of its own (session/private-session.ts).
      calls.map((c) => runForSession(sessionId, () => executeSingleTool(c, toolMap, security, toolPolicy, threatEngine, rbac, callerRole, sessionId, onEvent, signal, priorMessages, runId, operationId, callContext, heap, step))),
    );
  };

  let i = 0;
  try {
    while (i < toolCalls.length) {
      if (over()) break;
      const tc = toolCalls[i];
      const tool = toolMap.get(tc.name);

      if (isParallelSafe(tool)) {
        const batch: typeof toolCalls = [tc];
        while (i + 1 < toolCalls.length) {
          const next = toolCalls[i + 1];
          // Stop the batch at a parallel-unsafe tool, OR at one that would put the
          // egress class and the sensitive-read/path class in the same concurrent
          // Promise.all (R4-09). The next tool still runs — just in the next
          // (sequential) batch, after this one's reads have completed and tainted.
          if (isParallelSafe(toolMap.get(next.name)) && isBatchCompatible(next.name, batch)) {
            batch.push(next);
            i++;
          } else break;
        }
        // Width cap: at most `width` (LAX_MAX_PARALLEL_TOOLS, default 8) calls in
        // flight at once, so a wide fan-out can't hold every result buffer
        // simultaneously. Sub-batches run sequentially in order; a batch ≤ the
        // cap is one Promise.all exactly as before. Each sub-batch takes a fresh
        // heap sample.
        for (let start = 0; start < batch.length; start += width) {
          if (start > 0 && over()) break;
          const parallel = await runBatch(batch.slice(start, start + width));
          results.push(...parallel.flat());
        }
      } else {
        const [msgs] = await runBatch([tc]);
        results.push(...msgs);
      }
      i++;
    }
  } finally {
    barge.dispose();
    step.dispose();
  }

  announceNoticedDeletes(noticed, results, onEvent, sessionId);
  return results;
}
