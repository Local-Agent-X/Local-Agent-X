/**
 * Non-blocking advisory resource-lock held-set for the canonical-loop scheduler.
 *
 * A process-global set of the singleton resources currently held by an in-flight
 * op. The one real, non-redundant case today is the single local GPU: two ops
 * that both route to the local model provider (Ollama, maxConcurrent=1) would
 * otherwise contend on `gpu:0`. Ops declare the resources they need via
 * `Op.resourceLocks`; the scheduler serializes ops that share a held key.
 *
 * ADVISORY + NON-BLOCKING by design: an op whose lock is already held is
 * SKIPPED and left in the queue (the scheduler tries later ops, then retries it
 * on the next pump when the lock releases) — the pump never awaits a lock. This is
 * deliberately NOT the `withProjectLock` / op-store / browser-mutex promise
 * chain: those block/await a turn. The scheduler must never block its pump, so
 * it needs a synchronous "is this busy right now?" check instead of a lock it
 * can wait on. A running op whose turn waits on other work (a tool whose policy
 * row has `timeoutMs: 0`: a build, a sub-agent, a delegated op) yields its
 * model's locks and awaits them back outside the pump, before its next model call.
 *
 * Single-holder invariant: because the scheduler acquires a lock in the same
 * synchronous pump pass in which it checks `anyHeld` (JS is single-threaded and
 * the pump self-guards with a `pumping` flag), two ops can never both hold the
 * same key. A plain Set — not a refcount — is therefore correct.
 *
 * Undefined/empty `locks` are always no-ops: an op with no declared locks is
 * never gated and never touches this set, so existing behavior for every
 * lock-free op is byte-unchanged.
 */

const held = new Set<string>();
const resumeWaiters = new Set<() => void>();

class OpResourceReservation {
  /** The locks given back while the op waits on other work; empty when none are. */
  private yielded: string[] = [];
  private closed = false;
  private wakeResume?: () => void;

  constructor(private readonly locks: string[], private readonly onYield: () => void) {
    acquire(locks);
  }

  /** Give back the locks the op's model call holds (`modelLocks`, from its
   *  provider) while a tool of its turn waits on other work. Never a lock the
   *  op did not take, and never one it took for something other than its model. */
  yieldWhileWaiting(modelLocks: readonly string[]): void {
    if (this.closed || this.yielded.length) return;
    this.yielded = this.locks.filter((key) => modelLocks.includes(key));
    if (!this.yielded.length) return;
    release(this.yielded);
    this.onYield();
  }

  resume(signal?: AbortSignal): boolean | Promise<boolean> {
    if (this.closed || signal?.aborted) return false;
    if (!this.yielded.length) return true;
    return new Promise<boolean>((resolve) => {
      const finish = (resumed: boolean) => {
        resumeWaiters.delete(wake);
        this.wakeResume = undefined;
        signal?.removeEventListener("abort", wake);
        resolve(resumed);
      };
      const wake = () => {
        if (this.closed || signal?.aborted) return finish(false);
        if (anyHeld(this.yielded)) return;
        acquire(this.yielded);
        this.yielded = [];
        finish(true);
      };
      this.wakeResume = wake;
      resumeWaiters.add(wake);
      signal?.addEventListener("abort", wake, { once: true });
      wake();
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.wakeResume?.();
    release(this.locks.filter((key) => !this.yielded.includes(key)));
  }
}

// Key by the exact launch object, so an evicted turn cannot touch a replacement's reservation.
const reservations = new WeakMap<object, OpResourceReservation>();

export function reserveOpResources(op: object, locks: string[], onYield: () => void): () => void {
  const reservation = new OpResourceReservation(locks, onYield);
  reservations.set(op, reservation);
  return () => reservation.close();
}

/** The op's turn is about to wait on other work: let that work have the op's model locks. */
export function yieldModelLocksWhileWaiting(op: object, modelLocks: readonly string[]): void {
  reservations.get(op)?.yieldWhileWaiting(modelLocks);
}

/** Before the op's next model call: take back what it yielded, once free. */
export function resumeOpModelLocks(op: object, signal?: AbortSignal): boolean | Promise<boolean> {
  return reservations.get(op)?.resume(signal) ?? !signal?.aborted;
}

/** True if ANY lock in `locks` is currently held by an in-flight op. */
export function anyHeld(locks: string[] | undefined): boolean {
  if (!locks || locks.length === 0) return false;
  for (const l of locks) {
    if (held.has(l)) return true;
  }
  return false;
}

/** Mark every lock in `locks` as held. Pair with `release`. No-op if empty. */
function acquire(locks: string[]): void {
  for (const l of locks) held.add(l);
}

/** Release every lock in `locks`. Idempotent (Set.delete of an absent key is a
 *  no-op). No-op if empty. */
function release(locks: string[]): void {
  for (const l of locks) held.delete(l);
  for (const wake of resumeWaiters) wake();
}

/** Test helper — drop all held locks so suites start from a clean set. */
export function resetResourceLocks(): void {
  held.clear();
}
