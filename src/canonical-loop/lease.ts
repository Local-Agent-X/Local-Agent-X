/** Cross-process op lease ownership and expiry. */
import { readOp, tryWithOpLock } from "../ops/op-store.js";
import { persistOpKeepingSignalsStrict } from "./op-persist.js";
import type { Op } from "../ops/types.js";

export interface LeaseConfig {
  leaseDurationMs: number;
  heartbeatIntervalMs: number;
}

export interface LeaseClaim {
  owner: string;
  generation: number;
}

export type LeaseAcquireResult =
  | { ok: true; claim: LeaseClaim }
  | { ok: false; reason: "unknown_op" | "held" | "lock_unavailable" | "generation_exhausted" | "persistence_failed" };

export type LeaseActionResult =
  | { ok: true }
  | { ok: false; reason: "unknown_op" | "claim_lost" | "lock_unavailable" | "persistence_failed" };

export type LeaseRecoveryResult =
  | { ok: true; op: Op; expiredClaim: LeaseClaim | null }
  | { ok: false; reason: "unknown_op" | "claim_changed" | "lease_fresh" | "lock_unavailable" | "not_recoverable" | "persistence_failed" };

export type LeaseRecoveryRunResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: "unknown_op" | "claim_changed" | "lease_fresh" | "lock_unavailable" | "not_recoverable" | "persistence_failed" };

export type LeaseClaimRunResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: "unknown_op" | "claim_lost" | "lock_unavailable" };

// Ops can widen the default lease window without a code change via
// LAX_LEASE_DURATION_MS, read once at module load. The floor keeps a briefly
// starved event loop from expiring a lease mid-turn (a live-run failure at the
// old 30s default); the ceiling keeps a dead worker from wedging an op past ten
// minutes. Out-of-range or unset falls back to 60s (6 heartbeats per lease).
const MIN_LEASE_DURATION_MS = 30_000;
const MAX_LEASE_DURATION_MS = 600_000;
const FALLBACK_LEASE_DURATION_MS = 60_000;

function resolveDefaultLeaseDurationMs(): number {
  const parsed = Number(process.env.LAX_LEASE_DURATION_MS);
  if (Number.isInteger(parsed) && parsed >= MIN_LEASE_DURATION_MS && parsed <= MAX_LEASE_DURATION_MS) {
    return parsed;
  }
  return FALLBACK_LEASE_DURATION_MS;
}

const DEFAULT_LEASE_CONFIG: LeaseConfig = {
  leaseDurationMs: resolveDefaultLeaseDurationMs(),
  heartbeatIntervalMs: 10_000,
};

let CONFIG: LeaseConfig = { ...DEFAULT_LEASE_CONFIG };
type LeaseRacePoint = "before_acquire_lock" | "acquire_lock_wait_exhausted" | "before_recovery_lock";
let raceHook: ((point: LeaseRacePoint) => void) | null = null;
// The clock every lease expiry is stamped and judged by. A test drives expiry
// by moving it; a lease shortened under the real clock instead expires on any
// stall longer than the lease, which a slow CI runner produces routinely.
let leaseNow: () => number = Date.now;

export function getLeaseConfig(): LeaseConfig {
  return { ...CONFIG };
}

export function setLeaseConfig(partial: Partial<LeaseConfig>): void {
  CONFIG = { ...CONFIG, ...partial };
}

export function resetLeaseConfig(): void {
  CONFIG = { ...DEFAULT_LEASE_CONFIG };
  raceHook = null;
  leaseNow = Date.now;
}

/** Test seam: the clock leases are stamped and judged by (reset by resetLeaseConfig). */
export function setLeaseClock(now: () => number): void {
  leaseNow = now;
}

/** Test-only deterministic seam for changing the row between observation and lock. */
export function _setLeaseRaceHookForTest(hook: ((point: LeaseRacePoint) => void) | null): void {
  raceHook = hook;
}

/** A fresh owner, including the same worker id, is already a distinct claim.
 * Callers refresh only by presenting the exact claim to heartbeatLease. */
export function acquireLease(opId: string, workerId: string): LeaseAcquireResult {
  raceHook?.("before_acquire_lock");
  const first = tryAcquireLease(opId, workerId);
  if (first !== "lock_wait_exhausted") return first;
  // The row could not say yet: the lock's holder may be the winner, still
  // writing its claim. A process's first read can take a second on a slow
  // disk, longer than one lock budget, and the Windows runner caught 2 of 23
  // losers answering lock_unavailable in that gap (2026-11-24). Wait one more
  // budget and judge from that attempt; a lock held the whole time is still
  // lock_unavailable.
  raceHook?.("acquire_lock_wait_exhausted");
  const second = tryAcquireLease(opId, workerId);
  return second === "lock_wait_exhausted" ? { ok: false, reason: "lock_unavailable" } : second;
}

/** One attempt: the result, or "lock_wait_exhausted" when the lock stayed
 *  busy for its whole budget and the persisted row cannot say the lease is
 *  held. */
function tryAcquireLease(opId: string, workerId: string): LeaseAcquireResult | "lock_wait_exhausted" {
  const locked = tryWithOpLock(opId, (): LeaseAcquireResult => {
    const op = readOp(opId);
    if (!op) return { ok: false, reason: "unknown_op" };
    if (!op.canonical) op.canonical = {};
    const current = leaseClaimFromOp(op);
    if (current && !isLeaseExpired(op)) return { ok: false, reason: "held" };

    const generation = persistedGeneration(op) + 1;
    if (!Number.isSafeInteger(generation)) return { ok: false, reason: "generation_exhausted" };
    const claim = { owner: workerId, generation };
    op.canonical.leaseOwner = claim.owner;
    op.canonical.leaseGeneration = claim.generation;
    op.canonical.leaseExpiresAt = newExpiry();
    op.workerId = workerId;
    if (!persistOpKeepingSignalsStrict(op, { preserveLeaseFromDisk: false })) {
      return { ok: false, reason: "persistence_failed" };
    }
    return { ok: true, claim };
  });
  if (locked.acquired) return locked.value;
  // The lock is a write lock; "held" is a read of state only the holder
  // writes, atomically. A caller that waited out the lock budget behind the
  // winner (24 contenders on a slow disk, 2026-10-01 CI) must learn the lease
  // is held, not that a lock was busy. lock_unavailable stays the answer only
  // when the persisted row cannot say.
  const op = readOp(opId);
  if (leaseClaimFromOp(op) && !isLeaseExpired(op)) return { ok: false, reason: "held" };
  return "lock_wait_exhausted";
}

export function heartbeatLease(opId: string, claim: LeaseClaim): LeaseActionResult {
  const locked = tryWithOpLock(opId, (): LeaseActionResult => {
    const op = readOp(opId);
    if (!op) return { ok: false, reason: "unknown_op" };
    if (!sameClaim(leaseClaimFromOp(op), claim)) return { ok: false, reason: "claim_lost" };
    op.canonical!.leaseExpiresAt = newExpiry();
    if (!persistOpKeepingSignalsStrict(op, { preserveLeaseFromDisk: false })) {
      return { ok: false, reason: "persistence_failed" };
    }
    return { ok: true };
  });
  return locked.acquired ? locked.value : { ok: false, reason: "lock_unavailable" };
}

export function releaseLease(opId: string, claim: LeaseClaim): LeaseActionResult {
  const locked = tryWithOpLock(opId, (): LeaseActionResult => {
    const op = readOp(opId);
    if (!op) return { ok: false, reason: "unknown_op" };
    if (!sameClaim(leaseClaimFromOp(op), claim)) return { ok: false, reason: "claim_lost" };
    op.canonical!.leaseOwner = null;
    op.canonical!.leaseExpiresAt = null;
    op.workerId = undefined;
    if (!persistOpKeepingSignalsStrict(op, { preserveLeaseFromDisk: false })) {
      return { ok: false, reason: "persistence_failed" };
    }
    return { ok: true };
  });
  return locked.acquired ? locked.value : { ok: false, reason: "lock_unavailable" };
}

/** Execute a worker-owned commit while the exact lease generation remains
 * current. The strict cross-process lock prevents a replacement acquire from
 * interleaving any writes performed by the callback. */
export function withCurrentLeaseClaim<T>(
  opId: string,
  claim: LeaseClaim,
  run: (op: Op) => T,
): LeaseClaimRunResult<T> {
  const locked = tryWithOpLock(opId, (): LeaseClaimRunResult<T> => {
    const op = readOp(opId);
    if (!op) return { ok: false, reason: "unknown_op" };
    if (!sameClaim(leaseClaimFromOp(op), claim)) return { ok: false, reason: "claim_lost" };
    return { ok: true, value: run(op) };
  });
  return locked.acquired ? locked.value : { ok: false, reason: "lock_unavailable" };
}

/** Re-check an observed claim under the strict op lock and clear only that
 * expired generation. A null observation proves the row is still ownerless. */
export function clearObservedExpiredLease(
  opId: string,
  observed: LeaseClaim | null,
): LeaseRecoveryResult {
  const result = withObservedExpiredLeaseRecovery(opId, observed, (op, expiredClaim) => ({
    ok: true as const,
    op,
    expiredClaim,
  }));
  return result.ok ? result.value : result;
}

/** Keep recovery bookkeeping under the same strict lock as the exact clear.
 * Reentrant op persistence remains serialized; a replacement cannot acquire
 * until the callback has committed the recovered state. */
export function withObservedExpiredLeaseRecovery<T>(
  opId: string,
  observed: LeaseClaim | null,
  recover: (op: Op, expiredClaim: LeaseClaim | null) => T,
  canRecover: (op: Op) => boolean = () => true,
): LeaseRecoveryRunResult<T> {
  raceHook?.("before_recovery_lock");
  const locked = tryWithOpLock(opId, (): LeaseRecoveryRunResult<T> => {
    const op = readOp(opId);
    if (!op) return { ok: false, reason: "unknown_op" };
    const current = leaseClaimFromOp(op);
    if (!sameClaim(current, observed)) return { ok: false, reason: "claim_changed" };
    if (current && !isLeaseExpired(op)) return { ok: false, reason: "lease_fresh" };
    if (!canRecover(op)) return { ok: false, reason: "not_recoverable" };
    const malformedOwner = op.canonical?.leaseOwner != null && current === null;
    if (current || malformedOwner) {
      if (!op.canonical) op.canonical = {};
      op.canonical!.leaseOwner = null;
      op.canonical!.leaseExpiresAt = null;
      op.workerId = undefined;
      if (!persistOpKeepingSignalsStrict(op, { preserveLeaseFromDisk: false })) {
        return { ok: false, reason: "persistence_failed" };
      }
    }
    return { ok: true, value: recover(op, current) };
  });
  return locked.acquired ? locked.value : { ok: false, reason: "lock_unavailable" };
}

export function leaseClaimFromOp(op: Op | null | undefined): LeaseClaim | null {
  const owner = op?.canonical?.leaseOwner;
  if (typeof owner !== "string" || owner.length === 0) return null;
  return { owner, generation: persistedGeneration(op) };
}

export function isLeaseExpired(op: Op | null | undefined): boolean {
  const expiresAt = op?.canonical?.leaseExpiresAt;
  if (!expiresAt) return leaseClaimFromOp(op) !== null;
  const ms = Date.parse(expiresAt);
  return !Number.isFinite(ms) || ms <= leaseNow();
}

/** Whether a lease expiring at `expiresAt` is live and was last renewed at `since` (ms) or later. */
export function leaseRenewedSince(expiresAt: string | null, since: number): boolean {
  const ms = Date.parse(expiresAt ?? "");
  return ms > leaseNow() && ms - CONFIG.leaseDurationMs >= since;
}

function persistedGeneration(op: Op | null | undefined): number {
  const value = op?.canonical?.leaseGeneration;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function sameClaim(a: LeaseClaim | null, b: LeaseClaim | null): boolean {
  return a === null || b === null
    ? a === b
    : a.owner === b.owner && a.generation === b.generation;
}

function newExpiry(): string {
  return new Date(leaseNow() + CONFIG.leaseDurationMs).toISOString();
}
