/**
 * Live cost-ledger writer for canonical-loop ops.
 *
 * Always-on observer on the canonical event seam (`emit`). When an op
 * terminates (`state_changed` → succeeded|failed|cancelled), it aggregates
 * the op's real per-turn token usage and writes one row into the
 * user-facing cost ledger (cost-tracker's `trackUsage`), which backs
 * getTodayCost / getSessionCost / getUsageSummary.
 *
 * This is the production writer that makes those readers non-empty — soak
 * (soak-metrics.ts) only emits an estimate into its own JSONL canary and is
 * gated behind CANONICAL_LOOP_SOAK + skipped under test; this writer is
 * decoupled from the soak flag and runs unconditionally.
 *
 * Pure instrumentation — never throws, never blocks the op terminal path.
 * Ops with no token payload (`sawAnyUsage` false / `model` null) — e.g. the
 * FakeAdapter used in tests — are naturally skipped, so no test gate is
 * needed.
 */
import { aggregateOpUsage } from "./op-usage.js";
import { readOp } from "../ops/op-store.js";
import { trackUsage } from "../cost-tracker.js";
import { OP_TYPE } from "../ops/op-types.js";
import type { CanonicalEvent } from "./types.js";

import { createLogger } from "../logger.js";
const logger = createLogger("canonical-loop.cost-recording");

/** The figures check and its correction: their spend is what the check's
 *  share of a session is measured on (figure-check-share.ts). */
const FIGURES_CHECK_TYPES: ReadonlySet<string> = new Set([OP_TYPE.verifyDeliverable, OP_TYPE.correctDeliverable]);

let warnedOnce = false;

export function recordCostEvent(event: CanonicalEvent): void {
	try {
		if (event.type !== "state_changed") return;
		const body = (event.body ?? {}) as Record<string, unknown>;
		const to = body.to as string | undefined;
		if (to !== "succeeded" && to !== "failed" && to !== "cancelled") return;

		const opId = event.opId;
		const usage = aggregateOpUsage(opId);
		// No real token payload (e.g. FakeAdapter ops) → nothing to bill.
		if (!usage.sawAnyUsage || !usage.model) return;

		const op = readOp(opId);
		const sessionId = op?.canonical?.sessionId ?? null;
		const provider = op?.contextPack?.routing?.preferredProvider ?? null;
		const authSource = op?.contextPack?.routing?.authSource;

		// Grok's and GPT's cached tokens are a slice INSIDE their input count
		// (promptCachedTokens); the ledger, like Anthropic's usage, holds cache
		// reads beside the input. Moved out of the input and into the reads, they
		// are priced at the cache rate instead of the full input rate: every Grok
		// and GPT op was shadow-priced as if nothing were cached (2026-11-27).
		const cachedInInput = Math.min(usage.promptCachedTokens, usage.usageInputTokens);
		trackUsage(
			sessionId ?? "unknown",
			usage.model,
			provider ?? "unknown",
			usage.usageInputTokens - cachedInInput,
			usage.usageOutputTokens,
			undefined,
			authSource,
			// aggregateOpUsage already sums these across every op_turn; passing
			// them is what makes the ledger's cost the op's real cost. sawAnyCache
			// distinguishes "this transport reports no cache fields" from "zero
			// cached tokens" — absent must not bill as zero on a path that simply
			// never recorded them.
			usage.sawAnyCache
				? { readTokens: usage.cacheReadTokens + cachedInInput, writeTokens: usage.cacheCreateTokens }
				: undefined,
			op && FIGURES_CHECK_TYPES.has(op.type) ? "figures-check" : undefined,
		);
	} catch (e) {
		if (!warnedOnce) {
			warnedOnce = true;
			logger.warn(`[cost] event hook failed (further suppressed): ${(e as Error).message}`);
		}
	}
}

/** Test-only: reset the warn-once latch. */
export function _resetCostRecordingForTests(): void {
	warnedOnce = false;
}
