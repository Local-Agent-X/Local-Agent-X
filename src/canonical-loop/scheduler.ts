/**
 * Single-process canonical-loop scheduler (Issue 03 scope).
 *
 * The scheduler holds no DB-level row lease — for Issue 03 the in-process
 * `active` map is the single source of who is driving an op. Issue 08
 * promotes leasing to the DB (heartbeat-driven re-leasing).
 */
import type { Op } from "../ops/types.js";
import type { Adapter } from "./adapter-contract.js";
import type { CanonicalLane } from "./types.js";
import type { LAXConfig } from "../types.js";
import { readOp } from "../ops/op-store.js";
import { resolveAdapterFactory } from "./runtime.js";
import { anyHeld, reserveOpResources, resetResourceLocks, setResourceSeats } from "./resource-locks.js";
import type { ExecutionBackend, ExecutionHandle } from "./execution-backend.js";
import { resolveRegisteredExecutionBackend } from "./execution-backend-registry.js";
import { applyPreLeaseCancel } from "./cancel-handler.js";
import {
  ensureExecutionPlacement,
  ExecutionPlacementRetryError,
  markExecutionPlacementReady,
  parseExecutionPlacement,
  type PlacementWakeResult,
} from "./execution-placement.js";
import { emit } from "./event-emitter.js";
import { transitionOp, IllegalTransitionError, registerTerminalObserver } from "./state-machine.js";
import { createLogger } from "../logger.js";
import { recoverRejectedExecutionLaunch } from "./execution-launch-recovery.js";
import { LiveExecutionOwnerError } from "./process-execution-claim.js";
import { DependencySchedulerCoordinator } from "./dependency-scheduler.js";
import { isPrivateSession, markSessionPrivate, privateSessionInScope, runForSession } from "../session/private-session.js";
import { localJobSeats, runAsModelCaller } from "../local-runtimes/gpu-slots.js";
import { TROUBLE_TO_OTHERS } from "./public/others-words.js";

const logger = createLogger("canonical-loop.scheduler");

// The local GPU seats one build job, or two when its runtime has a slot for
// each beside the chat's (local-runtimes/gpu-slots.ts).
setResourceSeats("gpu:0", localJobSeats);

/** Why an op may not launch, as its failure says it. */
export interface LaunchRefusal { code: string; message: string }

/** Whether a run an approved caller's turn handed on may start: null when it may. */
export type CallerWorkAdmission = (op: Op) => LaunchRefusal | null;

let callerWorkAdmission: CallerWorkAdmission | null = null;

/**
 * The check every op whose stamp names an approved caller
 * (Op.startedBy.peerId) passes right before it launches, registered by the
 * module that serves callers (mcp-serve/handed-on-admission.ts) at boot, so
 * this loop never imports it. Answers the unregistering function.
 */
export function registerCallerWorkAdmission(check: CallerWorkAdmission): () => void {
  callerWorkAdmission = check;
  return () => { if (callerWorkAdmission === check) callerWorkAdmission = null; };
}

/**
 * Null when `op` may launch as far as who started it goes. A caller's run
 * fails closed, that op alone: with no check registered it would run
 * uncounted, and a check that throws (its count's log unwritable, a lock
 * timeout) must not stop the scheduler, which would leave the op at the head
 * of the queue and every op behind it, the owner's included, unlaunched.
 */
function admitCallerWork(op: Op): LaunchRefusal | null {
  if (typeof op.startedBy?.peerId !== "string") return null;
  if (!callerWorkAdmission) {
    return { code: "caller_admission_unregistered", message: "This machine could not count this work against the caller that started it, so it was not run." };
  }
  try {
    return callerWorkAdmission(op);
  } catch (error) {
    logger.error(`caller admission failed for ${op.id}: ${(error as Error).message}`);
    return { code: "caller_count_unavailable", message: "This machine could not count this work against the caller that started it, so it was not run." };
  }
}
const defaultExecutionBackendResolver = resolveRegisteredExecutionBackend;
let resolveExecutionBackend = defaultExecutionBackendResolver;

/** Test-only dependency seat for scheduler parity tests. Production always
 * resolves the registry's default built-in backend. */
export function _setExecutionBackendResolverForTest(
  resolver: ((id?: string, op?: Op) => ExecutionBackend) | null,
): void {
  resolveExecutionBackend = resolver ?? defaultExecutionBackendResolver;
}

// Static fallback caps. The `interactive` lane's cap is config-driven
// (maxInteractiveSessions) when a config reader is wired at boot; these are
// the defaults used in tests and before wiring. Importing config.ts directly
// here would drag its boot-time watchers into this hot module — instead boot
// injects a live reader via setLaneCapConfigReader (mirrors how the rest of
// canonical-loop stays config.ts-free, taking values via env/options).
const STATIC_LANE_CAPS: Record<CanonicalLane, number> = {
  interactive: 10,
  build: 2,
  ide: 1,
  background: 1,
  agent: 5,
};

let capConfigReader: (() => LAXConfig) | null = null;

/** Boot wires the live runtime-config reader so config-driven lane caps
 *  (maxInteractiveSessions) take effect — and track hot-reload. */
export function setLaneCapConfigReader(fn: (() => LAXConfig) | null): void {
  capConfigReader = fn;
}

function laneCap(lane: CanonicalLane): number {
  const cfg = capConfigReader?.();
  if (lane === "interactive") return cfg?.maxInteractiveSessions ?? STATIC_LANE_CAPS.interactive;
  if (lane === "agent") return cfg?.maxSubAgents ?? STATIC_LANE_CAPS.agent;
  return STATIC_LANE_CAPS[lane] ?? 1;
}

// Global stampede ceiling on total in-flight workers across ALL lanes, so a
// runaway fan-out can't launch past the sum of the per-lane caps (~19). Sits
// ABOVE the per-lane maxes (interactive 10, agent 5), so normal per-lane usage
// is NOT throttled — it only bounds a stampede. Config-driven via
// maxConcurrentAgents; production default is intended to become cores−2
// auto-scaling (a follow-up) — NOT implemented here.
const GLOBAL_CAP_FALLBACK = 12;
function globalCap(): number {
  return capConfigReader?.()?.maxConcurrentAgents ?? GLOBAL_CAP_FALLBACK;
}

interface QueuedOp {
  opId: string;
  lane: CanonicalLane;
}

const queue: QueuedOp[] = [];
const active = new Map<string, ExecutionHandle>();
// Ops the scheduler has reserved a lane slot for but whose worker hasn't
// registered in `active` yet — i.e. the window across `await factory()` in
// launch(). Without tracking this, an op is invisible to the `active.has`
// guard during adapter construction, so a re-enqueue (mid-turn inject / a new
// message for the same op) slips past and the op is launched twice: two lane
// increments, one decrement, one permanently leaked slot.
// Each reservation is owned by the launch that made it (the token), so an
// earlier launch of the same op settling late — evicted by recovery and
// already relaunched — cannot erase the relaunch's reservation.
const launching = new Map<string, symbol>();
const inFlightCount = (): number => active.size + launching.size;
const activeByLane = new Map<CanonicalLane, number>();
// Resource locks held by each committed slot, keyed by opId. The source of
// truth for what to `release` — recorded at the acquire site so a slot's lock
// can be freed WITHOUT re-reading the op from disk. A recovery that deletes the
// op dir mid-flight makes `readOp` return null; releasing off the op in that
// window would silently skip and STRAND the lock forever (a leaked gpu:0 =
// permanent deadlock of every local-model op). Keying release off this map
// instead keeps release independent of the disk re-read.
const activeLocks = new Map<string, () => void>();
const deferred = new Map<string, NodeJS.Timeout>();
let pumping = false;
const dependencyCoordinator = new DependencySchedulerCoordinator({
  enqueue: enqueueOp,
  pump: pumpScheduler,
});
registerTerminalObserver((op) => dependencyCoordinator.terminal(op.id));

/** Re-enter the existing scheduler after a durable retry backoff. The op's
 * retryNotBefore column is the source of truth across restart; this timer is
 * only the current process's wake-up optimization. */
export function scheduleQueuedRetry(opId: string, lane: CanonicalLane, delayMs: number): void {
  if (deferred.has(opId)) return;
  const timer = setTimeout(() => {
    deferred.delete(opId);
    if (active.has(opId) || launching.has(opId)) {
      scheduleQueuedRetry(opId, lane, 5);
      return;
    }
    if (readOp(opId)?.canonical?.state !== "queued") return;
    if (!queue.some(item => item.opId === opId)) queue.push({ opId, lane });
    pumpScheduler();
  }, Math.max(0, delayMs));
  timer.unref?.();
  deferred.set(opId, timer);
}

export function enqueueOp(opId: string, lane: CanonicalLane): void {
  if (active.has(opId) || launching.has(opId)) return;
  if (queue.find(q => q.opId === opId)) return;
  const queued = readOp(opId);
  // Work a private chat starts (a worker, a build's op) is private too, and
  // stays so after a restart (session/private-session.ts).
  if (privateSessionInScope() && queued?.sessionId && !isPrivateSession(queued.sessionId)) markSessionPrivate(queued.sessionId);
  const notBefore = queued?.canonical?.retryNotBefore;
  const delay = notBefore ? Date.parse(notBefore) - Date.now() : 0;
  if (Number.isFinite(delay) && delay > 0) {
    scheduleQueuedRetry(opId, lane, delay);
    return;
  }
  const timer = deferred.get(opId);
  if (timer) clearTimeout(timer);
  deferred.delete(opId);
  queue.push({ opId, lane });
}

/** Bypass a retry backoff only to deliver an already-persisted control signal
 * (currently queued cancel). The worker still owns signal precedence and the
 * state transition; this merely wakes it promptly. */
export function wakeQueuedOp(opId: string, lane: CanonicalLane): void {
  const timer = deferred.get(opId);
  if (timer) clearTimeout(timer);
  deferred.delete(opId);
  scheduleQueuedRetry(opId, lane, 0);
}

/** Durable backend wake. Only the exact recorded identity + token can make a
 * waiting placement runnable; stale target owners fail without enqueueing. */
export function wakeExecutionPlacement(
  opId: string,
  identity: { backendId: string; targetId: string },
  expectedRevision: number,
  wakeToken: string,
): PlacementWakeResult {
  const result = markExecutionPlacementReady(opId, identity, expectedRevision, wakeToken);
  if (!result.ok) return result;
  const op = readOp(opId);
  if (!op || op.canonical?.state !== "queued") return { ok: false, reason: "not_queued" };
  const timer = deferred.get(opId);
  if (timer) clearTimeout(timer);
  deferred.delete(opId);
  // Always schedule a fresh task, even when the current pump still contains
  // this op. A synchronous backend wake can land while placement validation is
  // on the stack: enqueueOp would see the old queue row, then the outer pump
  // would remove it using its stale `waiting` snapshot and lose the wake.
  // The deferred task runs after that stack unwinds, re-reads durable state,
  // and re-enters the same queue exactly once.
  scheduleQueuedRetry(opId, op.lane as CanonicalLane, 0);
  return result;
}

export function pumpScheduler(): void {
  if (pumping) return;
  pumping = true;
  try {
    let i = 0;
    while (i < queue.length) {
      // GLOBAL guard: stop launching once total in-flight workers (running +
      // mid-construction) hit the global cap, regardless of which lane is next.
      // This only throttles NEW launches — every in-flight op still completes
      // and releases via launch()'s finally / evictWorker, so it can't deadlock
      // even if the cap is somehow below the current in-flight set. Leaves the
      // remaining ops queued (same as the lane-full path below).
      if (inFlightCount() >= globalCap()) break;
      const q = queue[i];
      const cap = laneCap(q.lane);
      const inUse = activeByLane.get(q.lane) ?? 0;
      if (inUse >= cap) { i++; continue; }
      const op = readOp(q.opId);
      if (!op) { queue.splice(i, 1); continue; }
      if (applyPreLeaseCancel(op)) { queue.splice(i, 1); continue; }
      const dependencyDisposition = dependencyCoordinator.gate(op);
      if (dependencyDisposition !== "runnable") { queue.splice(i, 1); continue; }
      // A run an approved caller's turn handed on counts against its day, and
      // never starts once the caller is no longer served (admitCallerWork).
      const refusal = admitCallerWork(op);
      if (refusal) { queue.splice(i, 1); failLaunch(op, refusal.code, refusal.message); continue; }
      let backend: ExecutionBackend;
      let placement;
      try {
        const recorded = parseExecutionPlacement(op.canonical?.executionPlacement);
        backend = resolveExecutionBackend(recorded?.backendId, op);
        placement = ensureExecutionPlacement(op, backend);
      } catch (error) {
        queue.splice(i, 1);
        if (error instanceof ExecutionPlacementRetryError) {
          scheduleQueuedRetry(op.id, q.lane, 50);
          continue;
        }
        failPlacement(op, error as Error);
        continue;
      }
      if (placement.disposition === "waiting") {
        queue.splice(i, 1);
        continue;
      }
      const factory = backend.adapterProvisioning === "backend" ? null : resolveAdapterFactory(op);
      if (backend.adapterProvisioning !== "backend" && !factory) { i++; continue; }
      // Resource guard: an op that declares a singleton resource lock already
      // held by an in-flight op (e.g. two local-GPU ops sharing gpu:0) is
      // SKIPPED and left in the queue — non-blocking, same shape as the
      // lane-full path above, so other launchable ops still go. A release
      // re-pumps and retries it. No-op for every op without resourceLocks.
      if (anyHeld(op.resourceLocks)) { i++; continue; }
      activeByLane.set(q.lane, inUse + 1);
      const reservation = Symbol(q.opId);
      launching.set(q.opId, reservation);
      if (op.resourceLocks?.length) {
        activeLocks.set(op.id, reserveOpResources(op, [...op.resourceLocks], pumpScheduler));
      }
      queue.splice(i, 1);
      // Whose model calls these are, for the GPU's slots: the interactive lane
      // is the owner's chat, every other lane is work (gpu-slots.ts).
      void runForSession(op.sessionId, () => runAsModelCaller(op.lane === "interactive" ? "chat" : "work", () => launch(op, factory, backend, placement, reservation)));
    }
  } finally {
    pumping = false;
  }
}

async function launch(
  op: Op,
  factory: (() => Adapter | Promise<Adapter>) | null,
  backend: ExecutionBackend,
  placement: NonNullable<NonNullable<Op["canonical"]>["executionPlacement"]>,
  reservation: symbol,
): Promise<void> {
  const lane = op.lane as CanonicalLane;
  const releaseReservation = () => { if (launching.get(op.id) === reservation) launching.delete(op.id); };
  const leaseGenerationAtLaunch = op.canonical?.leaseGeneration ?? 0;
  let handle: ExecutionHandle | null = null;
  let launchError: Error | null = null;
  let launchPhase: "factory" | "backend" = "factory";
  try {
    const adapter = factory ? await factory() : null;
    launchPhase = "backend";
    if (backend.adapterProvisioning === "backend") {
      if (!backend.startWithoutAdapter) throw new Error("backend adapter provisioning is not implemented");
      handle = backend.startWithoutAdapter({ op, placement });
    } else {
      if (!adapter) throw new Error("parent adapter provisioning returned no adapter");
      handle = backend.start({ op, adapter, placement });
    }
    active.set(op.id, handle);
    releaseReservation(); // now tracked via `active`
    await handle.done;
  } catch (error) {
    launchError = error as Error;
    if (!(error instanceof LiveExecutionOwnerError)) logger.error(`execution launch failed for ${op.id}: ${launchError.message}`);
  } finally {
    releaseReservation();
    // Match every reserved lane slot unless recovery already evicted this
    // handle and installed a replacement owner.
    const stillOurs = handle !== null && active.get(op.id) === handle;
    const neverRegistered = handle === null;
    if (stillOurs) active.delete(op.id);
    if (stillOurs || neverRegistered) {
      activeByLane.set(lane, Math.max(0, (activeByLane.get(lane) ?? 1) - 1));
      // Release the resource lock paired with THIS slot's lane decrement — but
      // ONLY when the slot was still ours. If a replacement worker took over via
      // recovery's evictWorker (stillOurs=false, neverRegistered=false), it
      // already re-acquired the lock (a fresh activeLocks entry under the same
      // opId) and this stale finally must NOT free it or drop its map entry.
      activeLocks.get(op.id)?.();
      activeLocks.delete(op.id);
    }
    const backendOwnedSettlement = backend.adapterProvisioning === "backend";
    if ((launchError || backendOwnedSettlement) && (stillOurs || neverRegistered)) {
      const recovery = recoverRejectedExecutionLaunch(
        op.id, launchPhase === "backend", launchError, leaseGenerationAtLaunch,
      );
      if (recovery.kind === "retry") scheduleQueuedRetry(op.id, lane, recovery.delayMs);
      else if (backendOwnedSettlement && readOp(op.id)?.canonical?.state !== "queued") {
        dependencyCoordinator.terminal(op.id);
      }
    }
    pumpScheduler(); // re-pump: an op skipped on this lock (or lane) retries now
  }
}

function failPlacement(op: Op, error: Error): void {
  logger.error(`execution placement failed for ${op.id}: ${error.message}`);
  failLaunch(op, "execution_placement_invalid", error.message);
}

/** End a queued op that may not launch: failed, with why. */
function failLaunch(op: Op, code: string, message: string): void {
  emit(op.id, "error", { code, message, retryable: false, othersMessage: TROUBLE_TO_OTHERS });
  try { transitionOp(op, "failed", code); }
  catch (transitionError) {
    if (!(transitionError instanceof IllegalTransitionError)) throw transitionError;
  }
}

/**
 * Issue 08: evict a stale worker from the scheduler's bookkeeping so a
 * replacement can launch under the lane cap. Used by `recoverStaleOp`
 * (recovery.ts) — the original worker promise may be permanently
 * pending (true crash / process death simulation), so the scheduler
 * needs an explicit way to forget about it.
 *
 * Idempotent on already-evicted ops. Returns true if the op was evicted
 * here, false if there was no active worker for the op.
 */
export function evictWorker(opId: string): boolean {
  if (!active.has(opId)) return false;
  const op = readOp(opId);
  active.delete(opId);
  // Release the evicted slot's resource lock from the in-memory activeLocks map,
  // INDEPENDENT of the op re-read below. If recovery deleted the op dir mid-flight
  // `readOp` returns null, but the lock must still be freed — sourcing it from the
  // map (not `op.resourceLocks`) means a null re-read can never strand a gpu:0 and
  // deadlock every local-model op. Set.delete is idempotent, so a no-lock evict is
  // a harmless no-op.
  activeLocks.get(opId)?.();
  activeLocks.delete(opId);
  if (op) {
    const lane = op.lane as CanonicalLane;
    activeByLane.set(lane, Math.max(0, (activeByLane.get(lane) ?? 1) - 1));
  }
  // Re-pump so an op skipped on the just-released lock (or the freed lane slot)
  // retries. Recovery's relaunch branches pump again after re-enqueue, but its
  // terminal branches (cancelling→cancelled, exhausted→failed) do NOT — so an
  // otherwise-idle system would strand a skipped op without this. pumpScheduler
  // self-guards with `pumping`, so the extra call is safe. The evicted op is
  // not yet re-enqueued here, so this can only launch OTHER queued ops.
  pumpScheduler();
  return true;
}

/**
 * Test helper — resolves once the queue is empty AND every active worker
 * has finished. Worker promises are stored in `active`; we await them in
 * sequence and re-check until both structures drain.
 */
export async function awaitIdle(timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (active.size > 0 || launching.size > 0 || queue.length > 0 || deferred.size > 0) {
    if (Date.now() > deadline) {
      throw new Error(
        `awaitIdle timed out — ${active.size} active, ${queue.length} queued`,
      );
    }
    if (queue.length > 0) pumpScheduler();
    const next = active.values().next().value;
    if (next) {
      await next.done.catch(() => undefined);
    } else {
      await new Promise(r => setTimeout(r, 5));
    }
  }
}

export function resetScheduler(): void {
  queue.length = 0;
  active.clear();
  launching.clear();
  activeByLane.clear();
  for (const close of activeLocks.values()) close();
  activeLocks.clear();
  for (const timer of deferred.values()) clearTimeout(timer);
  deferred.clear();
  resetResourceLocks();
  pumping = false;
  capConfigReader = null;
  resolveExecutionBackend = defaultExecutionBackendResolver;
  dependencyCoordinator.reset();
}

export function rebuildDependencyScheduling(): void {
  dependencyCoordinator.rebuild();
}

/** Whether this process has the op in hand: a worker of its own drives it, or
 *  it waits here for a slot or for the end of a retry's wait. */
export function isHeldByScheduler(opId: string): boolean {
  return active.has(opId) || launching.has(opId) || deferred.has(opId) || queue.some(q => q.opId === opId);
}

export function schedulerSnapshot(): { queueDepth: number; activeCount: number } {
  return { queueDepth: queue.length + deferred.size, activeCount: inFlightCount() };
}
