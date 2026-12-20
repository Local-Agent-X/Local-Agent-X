/**
 * Verification-op submission — the heavy half of verification-trigger.ts,
 * loaded lazily on the first candidate so the trigger observer stays cheap.
 *
 * OP SHAPE: mirrors the delegated-op pipeline that ACTUALLY RUNS
 * (ops/tools/op-submit-async.ts → ops/tools/shared.ts buildOpFromArgs +
 * configureDelegatedRuntime). The canonical runtime does NOT dispatch by an
 * op-type registry — runtime.ts resolves adapter factories per op id, else
 * per lane — so a runnable op needs its OWN provider-exact sealed descriptor,
 * registered adapter factory, and installed tool runtime (the delegated
 * worker belt: read/web/spreadsheet/document tools, no op_submit* — exactly
 * the surface the verification brief's mandate needs). ops/tools/shared.ts
 * itself must not be imported from canonical-loop (it imports canonical-loop
 * internals — the interface-seal's known violation, being fixed in a parallel
 * chunk), so the construction is mirrored here from canonical-loop's own
 * seams; agent-runner/run.ts is the in-module precedent for the resolve →
 * seal → register → install → entry sequence.
 *
 * SESSION SPLIT (the anti-compounding invariant): the verifier's TOOL RUNTIME
 * runs under its own worker-scoped borrowed session `agent-op-<opId>` (the
 * operations-executor precedent, agency/handler-types.ts), so its web-fetch
 * ingestion marks and any files it writes land in ITS bucket — never growing
 * the parent session's sticky ingestion/artifact registries that feed the
 * trigger. The op is TRACKED (trackOpForSession) under the PARENT session,
 * and op.sessionId / canonical.sessionId stay the parent too, so AGENTS
 * cards, bg_op_completed, and pending notifications all route to the chat
 * that owns the deliverable. Read access is unaffected by the split: the
 * fresh SecurityLayer below starts with an empty per-session allow-set under
 * EITHER session id, and deliverable reads ride the workspace-floor file
 * access mode, which is session-independent. Intentional consequence:
 * canonical.sessionId ≠ descriptor.sessionId makes the op INELIGIBLE for the
 * process execution backend (process-execution-backend.ts isEligible), so it
 * runs on the default in-process backend — which is also what lets the
 * parent-session projection resolve through the live session map.
 *
 * FAILURE POSTURE: if the provider/runtime cannot be resolved, the op is NOT
 * submitted at all — no silent fallback onto the toolless lane-default
 * adapter, which could only produce a meaningless UNVERIFIABLE verdict. One
 * warn, skip; the set stays fingerprint-recorded (no retry storm) and the
 * next actual deliverable change re-fires.
 */
import { getRuntimeConfig } from "../config.js";
import { SecurityLayer } from "../security/index.js";
import { loadFileAccessModeAtLeast } from "../security/layer/index.js";
import { DELEGATED_WORKER_PROMPT } from "../server/background-jobs/prompts.js";
import { buildContextPack } from "../ops/context-pack-builder.js";
import { getRetryPolicy } from "../ops/heartbeat.js";
import { newOpId } from "../ops/op-store.js";
import { trackOpForSession } from "../ops/session-bridge.js";
import { delegatedToolsetForOp } from "../ops/tools/delegated-toolset.js";
import type { Op, OpBudget, OpVisibility } from "../ops/types.js";
import { toolsTagged } from "../tool-registry.js";
import type { ToolDefinition } from "../types.js";
import { buildVerificationBrief } from "./verification-brief.js";
import { VERIFICATION_OP_TYPE, type VerificationSubmitInput } from "./verification-spend.js";
import { armWorkerOpDeadline, configureWorkerOpRuntime } from "./worker-op-runtime.js";
import { canonicalLoopEntry } from "./index.js";
import { takeVerifyPass, verificationHeldMs } from "./verification-pause.js";

import { createLogger } from "../logger.js";
const logger = createLogger("canonical-loop.verification-submit");

/**
 * Budget for a verification pass. HONEST ACCOUNT of what binds on the
 * background lane:
 *   - maxTokens BINDS, as a STOP: worker.ts checks the op's cumulative-token
 *     ceiling after every turn (checkpoint-stop.ts evaluateTokenCeiling) and
 *     ends the op `succeeded / partial` with reason `token-ceiling`. Reaching
 *     it is an ordinary way for a multi-turn pass to end, not a fault — the
 *     meter is cumulative, so cost grows with the square of the turn count.
 *     Measured 2026-09-22: eight turns of document reads plus web fetches
 *     spent 85,419 against the 80,000 this used to be. Live 2026-11-24, once
 *     the check ran before "done": 80,000 ended a pass after six turns, before
 *     it fetched a single source, so every deck's note said "couldn't check".
 *     The audit's own shape sets the size: a read, two or three searches, two
 *     or three fetches and the verdict is ~10 turns whose prompts grow from
 *     ~12k to ~40k as the fetched pages pile up, ~250k on this meter.
 *   - maxWallTimeMs BINDS on running time, via the worker's own wall clock
 *     (worker-wall-clock.ts, every lane), which ends the pass `succeeded /
 *     partial` with its work kept. Passes that finished overnight 2026-12-20
 *     ran 24-274 s (median ~80 s) for up to six figures each, so five minutes
 *     is not what cuts a pass short. This module's deadline
 *     (armVerificationDeadline) bounds only the wait for a lane: counted from
 *     submit, it cancelled 50 passes that night, most of them seconds after
 *     they started behind the run's other passes.
 *   - maxIterations does NOT cap on the background lane — worker.ts treats
 *     it as a CHECKPOINT CADENCE there (emits iteration_checkpoint and
 *     resets the counter). 12 is therefore the verifier's checkpoint cadence;
 *     the real run bounds are the token ceiling and the deadline above.
 *   - maxSelfEditCalls: 0 — the belt has no self_edit tool anyway.
 */
export const VERIFICATION_OP_BUDGET: OpBudget = {
	maxIterations: 12,
	maxTokens: 300_000,
	maxWallTimeMs: 300_000,
	maxSelfEditCalls: 0,
};

/**
 * The belt for a figures audit (the verifier, and the correction after it):
 * the delegated worker's, without the step-list tools. Their brief is already
 * a fixed procedure, and given the step-list tools the open-steps seed told the
 * verifier to lay one out: live 2026-11-24 it spent six of its seven calls
 * creating and ticking off steps and ran out of budget before it fetched a
 * source. Without the tools the seed does not fire (it needs update_plan).
 */
export function figuresAuditBelt(tools: ToolDefinition[]): ToolDefinition[] {
	const stepList = new Set(toolsTagged("tasks"));
	return tools.filter((t) => !stepList.has(t.name));
}

/** What each submitted pass checked, kept for the correction that a
 *  DISCREPANCIES verdict submits (verification-correct.ts). In memory only: a
 *  restart loses it, and the verdict then goes to the agent as a rework
 *  instruction instead of correcting automatically. */
const TARGETS = new Map<string, { deliverables: string[]; parentOp: Op }>();

export function verificationTargetOf(opId: string): { deliverables: string[]; parentOp: Op } | undefined {
	return TARGETS.get(opId);
}

/** The verifier's borrowed worker-scoped runtime session (see SESSION SPLIT
 *  in the module header). isWorkerScopedSession() recognizes the `agent-`
 *  prefix, so the trash-scope observer treats it as machine-run too. */
export function verificationRuntimeSessionId(opId: string): string {
	return `agent-op-${opId}`;
}

/** One-line AGENTS-panel label (trackOpForSession); the full brief stays on
 *  op.task, where the worker seeds from — an 8KB mandate is not a card title. */
function panelLabel(parentTask: string): string {
	const oneLine = parentTask.replace(/\s+/g, " ").trim() || "(unknown task)";
	return `Verification pass: ${oneLine.length > 160 ? `${oneLine.slice(0, 160)}…` : oneLine}`;
}

/** Build the verification Op — shape pinned by verification-submit.test.ts.
 *  Exported separately so the shape is testable without runtime resolution. */
export async function buildVerificationOp(input: VerificationSubmitInput): Promise<Op> {
	const task = buildVerificationBrief({
		deliverables: input.deliverables,
		parentTask: input.parentOp.task,
		figures: input.figures,
	});
	const contextPack = await buildContextPack({
		description: task,
		lane: "background",
		budget: { ...VERIFICATION_OP_BUDGET },
	});
	return {
		id: newOpId(`op_${VERIFICATION_OP_TYPE}`),
		sessionId: input.sessionId,
		type: VERIFICATION_OP_TYPE,
		task,
		contextPack,
		lane: "background",
		retryPolicy: getRetryPolicy(VERIFICATION_OP_TYPE),
		ownerId: "local-user",
		visibility: "private" as OpVisibility,
		status: "pending",
		createdAt: new Date().toISOString(),
		attemptCount: 0,
		// Spawn lineage: the AGENTS panel nests this op under the op whose
		// deliverables it audits (dedup is fingerprint-based, not lineage-based).
		parentOpId: input.parentOp.id,
		// Harness-composed task text: the instruction-ledger middleware must
		// not mine the mandate prose for user constraints (see Op.taskProvenance).
		taskProvenance: "harness",
	};
}

/**
 * The verifier's runtime: the delegated worker belt (read/web/spreadsheet/
 * document tools, no op_submit*) under the workspace file boundary, installed
 * under the verifier's OWN worker-scoped session (module header). The resolve
 * → seal → register → install sequence is worker-op-runtime.ts, shared with
 * the pre-publish review.
 */
function configureVerificationRuntime(op: Op, runtimeSessionId: string): Promise<void> {
	return configureWorkerOpRuntime(op, runtimeSessionId, {
		tools: figuresAuditBelt(delegatedToolsetForOp("background")),
		systemPrompt: DELEGATED_WORKER_PROMPT,
		security: new SecurityLayer(getRuntimeConfig().workspace, loadFileAccessModeAtLeast("workspace")),
	});
}

/**
 * Arm the queue deadline for a submitted verification op: a pass that has not
 * started running by then is cancelled; one that runs is bounded by its own
 * wall clock (see the budget doc). The timer itself is worker-op-runtime.ts
 * armWorkerOpDeadline, shared with the pre-publish review, which counts its
 * wait too because someone is watching that one.
 */
export function armVerificationDeadline(opId: string, ms: number = VERIFICATION_QUEUE_CEILING_MS): void {
	armWorkerOpDeadline(opId, ms, "verification", { queuedOnly: true });
}

/** How long a pass may wait for a lane before it is given up. Waiting costs no
 *  tokens; the cap is for a lane that never frees, and matches the longest a
 *  turn's "done" waits for its check (figure-check-note.ts MAX_WAIT_MS). */
export const VERIFICATION_QUEUE_CEILING_MS = 15 * 60_000;

/**
 * Submit the verification op for a completed parent (trigger has already
 * gated on setting, dedup, and delta). Returns true when an op was actually
 * submitted. Never throws — the trigger fires this and forgets.
 * `beforeStart` learns the op's id before it can run, so a batch of a listed
 * check (figure-check-run.ts) is on record before its pass can end.
 */
export async function submitVerificationOp(input: VerificationSubmitInput, beforeStart?: (opId: string) => void): Promise<boolean> {
	try {
		// Paused by a rate limit, or this turn has started its most passes
		// (verification-pause.ts): a pass started now could only fail.
		if (verificationHeldMs() > 0) return false;
		if (!takeVerifyPass(input.parentOp.id)) return false;
		const op = await buildVerificationOp(input);
		// Runtime before visibility (agent-runner/run.ts posture): a failed
		// credential/endpoint/surface must not leave a ghost operation.
		await configureVerificationRuntime(op, verificationRuntimeSessionId(op.id));
		// The resolved model is refusing: pause instead of starting into it.
		if (verificationHeldMs(op.model) > 0) return false;
		TARGETS.set(op.id, { deliverables: [...input.deliverables], parentOp: input.parentOp });
		beforeStart?.(op.id);
		canonicalLoopEntry(op, { sessionId: input.sessionId, confirmRunning: false });
		trackOpForSession(op.id, input.sessionId, panelLabel(input.parentOp.task));
		armVerificationDeadline(op.id);
		logger.info(
			`[verify] submitted ${op.id} (parent=${input.parentOp.id}, lane=background, `
			+ `${input.deliverables.length} changed deliverable${input.deliverables.length === 1 ? "" : "s"})`,
		);
		return true;
	} catch (e) {
		logger.warn(`[verify] could not submit verification for ${input.parentOp.id}: ${(e as Error).message}`);
		return false;
	}
}
