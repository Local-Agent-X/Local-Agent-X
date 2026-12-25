/**
 * Retry policy + circuit breaker for ops.
 *
 * Per spec §18 + §20: bounded retries with backoff. Per spec §21.4:
 * per-op-type circuit breaker fires when a type fails too often inside a
 * rolling window.
 *
 * Worker-process heartbeats lived here before the canonical-loop migration
 * retired the fork pool; the recovery + retry policy is the part that
 * survived (canonical runners and op_submit_async still consult it).
 */
import type { Op, OpRetryPolicy } from "./types.js";
import { OP_TYPE, DELEGATED_OP_LABEL } from "./op-types.js";

export interface RecoveryDecision {
  shouldRetry: boolean;
  reason: string;
  nextDelayMs: number;
}

export function decideRecovery(
  op: Op,
  failureContext: { committingCallsAlreadyMade: boolean; reason: string },
): RecoveryDecision {
  const attempts = op.attemptCount ?? 0;
  // Ops persisted before the retryPolicy column existed may lack it on disk —
  // fall back to the per-type table rather than throwing inside the recovery
  // chokepoint.
  const policy = op.retryPolicy ?? getRetryPolicy(op.type);
  const max = policy.maxRecoveryAttempts;

  if (attempts >= max) {
    return { shouldRetry: false, reason: `attempts ${attempts}/${max} exhausted`, nextDelayMs: 0 };
  }
  if (failureContext.committingCallsAlreadyMade) {
    return {
      shouldRetry: false,
      reason: "side-effecting tool already executed; retry could double-mutate",
      nextDelayMs: 0,
    };
  }
  const backoffArr = policy.backoffMs;
  const nextDelayMs = backoffArr[Math.min(attempts, backoffArr.length - 1)] ?? 5_000;
  return { shouldRetry: true, reason: `retry ${attempts + 1}/${max} (${failureContext.reason})`, nextDelayMs };
}

const DEFAULT_RETRY_POLICY: OpRetryPolicy = {
  maxRecoveryAttempts: 3,
  backoffMs: [5_000, 30_000, 120_000],
};

/** RETRY_POLICIES keys of the provider-outage schedules (getProviderOutagePolicy). */
const PROVIDER_OUTAGE_INTERACTIVE = "provider_outage:interactive";
const PROVIDER_OUTAGE_OTHER = "provider_outage";

const RETRY_POLICIES: Record<string, OpRetryPolicy> = {
  "send_email":           { maxRecoveryAttempts: 1, backoffMs: [10_000] },
  "research_query":       { maxRecoveryAttempts: 5, backoffMs: [5_000, 30_000, 60_000, 120_000, 300_000] },
  [OP_TYPE.autopilotRound]: { maxRecoveryAttempts: 2, backoffMs: [30_000, 120_000] },
  [DELEGATED_OP_LABEL.buildApp]: { maxRecoveryAttempts: 3, backoffMs: [30_000, 60_000, 180_000] },
  [OP_TYPE.appBuild]:       { maxRecoveryAttempts: 3, backoffMs: [30_000, 60_000, 180_000] },
  [OP_TYPE.memoryConsolidation]: { maxRecoveryAttempts: 5, backoffMs: [60_000, 300_000, 600_000, 1_800_000, 3_600_000] },
  [OP_TYPE.selfEdit]:       { maxRecoveryAttempts: 2, backoffMs: [10_000, 60_000] },
  "smoke-test":           { maxRecoveryAttempts: 1, backoffMs: [5_000] },
  // A model provider briefly down before any answer reached the user (a 5xx,
  // overloaded, a timeout): the op is parked and sent again on the same
  // provider and model (canonical-loop/turn-loop/provider-recovery-ladder.ts).
  // Keyed by lane, not op type: chat waits about 2 minutes, every other lane
  // about 10. A rate limit is not on this schedule: it is waited until it
  // lifts, on the ladder's own steps.
  [PROVIDER_OUTAGE_INTERACTIVE]: { maxRecoveryAttempts: 3, backoffMs: [15_000, 30_000, 60_000] },
  [PROVIDER_OUTAGE_OTHER]: { maxRecoveryAttempts: 8, backoffMs: [15_000, 30_000, 60_000, 60_000, 60_000, 120_000, 120_000, 120_000] },
};

export function getRetryPolicy(opType: string): OpRetryPolicy {
  return RETRY_POLICIES[opType] ?? DEFAULT_RETRY_POLICY;
}

/** Each provider-outage wait is moved by up to this fraction either way, so
 *  ops parked by one outage do not all come back in the same second. */
export const PROVIDER_OUTAGE_JITTER = 0.2;
/** The longest single provider-outage wait, a provider's own Retry-After included. */
export const PROVIDER_WAIT_CAP_MS = 120_000;

/** The provider-outage schedule for an op's lane. */
export function getProviderOutagePolicy(lane: string | undefined): OpRetryPolicy {
  return RETRY_POLICIES[lane === "interactive" ? PROVIDER_OUTAGE_INTERACTIVE : PROVIDER_OUTAGE_OTHER];
}

/** The most an outage may be waited out on a lane: its whole schedule at the
 *  top of the jitter. A provider's longer wait ends the ladder sooner. */
export function providerOutageBudgetMs(lane: string | undefined): number {
  const total = getProviderOutagePolicy(lane).backoffMs.reduce((sum, ms) => sum + ms, 0);
  return Math.round(total * (1 + PROVIDER_OUTAGE_JITTER));
}

interface FailureBucket { failures: number[]; }
const CIRCUIT_BREAKER_THRESHOLD = 5;
const CIRCUIT_BREAKER_WINDOW_MS = 60 * 60 * 1000;
const failureHistory = new Map<string, FailureBucket>();

export function recordFailure(opType: string): boolean {
  const now = Date.now();
  let bucket = failureHistory.get(opType);
  if (!bucket) { bucket = { failures: [] }; failureHistory.set(opType, bucket); }
  bucket.failures.push(now);
  bucket.failures = bucket.failures.filter(t => now - t < CIRCUIT_BREAKER_WINDOW_MS);
  return bucket.failures.length >= CIRCUIT_BREAKER_THRESHOLD;
}

export function isCircuitOpen(opType: string): boolean {
  const bucket = failureHistory.get(opType);
  if (!bucket) return false;
  const now = Date.now();
  const recent = bucket.failures.filter(t => now - t < CIRCUIT_BREAKER_WINDOW_MS);
  return recent.length >= CIRCUIT_BREAKER_THRESHOLD;
}

export function resetCircuit(opType: string): void {
  failureHistory.delete(opType);
}
