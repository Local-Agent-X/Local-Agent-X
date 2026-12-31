// Public result/options surface for driveTurn. Lives here (not in
// ../types.ts) so the orchestrator owns its own contract and the
// re-export from ../turn-loop.ts stays the one stable seam external
// callers (worker, index) import from.

export interface DriveTurnResult {
  terminalReason: "done" | "error" | null;
  toolCount: number;
  messageCount: number;
  /** True if the turn was aborted mid-flight via cancel; commit was skipped. */
  cancelled: boolean;
  /** The turn's calls waited on other work (worker-wall-clock.ts stepWaited),
   *  so nothing new in it is no sign the op is stuck. */
  waited?: boolean;
  /** A retryable adapter report asks the worker to release its lease and
   * requeue through the op's durable retry policy instead of busy-looping. */
  retryCode?: string;
  /** Redacted provider text used only by the canonical failure taxonomy. */
  retryMessage?: string;
  /** With retryCode: the provider is briefly down, and this is the wait the
   * worker parks the op for (provider-recovery-ladder.ts) instead of the op's
   * own retry policy. */
  providerWait?: import("./provider-recovery-ladder.js").ProviderWaitPlan;
  /**
   * Set when a middleware in the canonical safety stack returned a non-
   * "continue" verdict. The worker uses this to override the natural
   * "break on terminal" logic — a `nudge` keeps the worker looping
   * (synthetic user message has been appended to op_messages), an `abort`
   * forces the worker to exit and transition the op to failed.
   */
  middlewareDirective?: {
    kind: "nudge" | "abort" | "suspend";
    reason: string;
    firedBy: string;
    message?: string;
  };
}

export interface DriveTurnOptions {
  /** Exact worker lease generation authorizing the post-turn publish. */
  leaseClaim?: import("../lease.js").LeaseClaim;
  /** Ends a wait to reacquire the model's GPU if this worker stops. */
  gpuWaitSignal?: AbortSignal;
  /**
   * Optional cancel-check called after the adapter resolves runTurn and
   * again after tool dispatch. If it returns true, the partial turn is
   * discarded — no commitTurn, no op_turns row, no op_messages, no
   * turn_committed event (PRD §13: cancel discards the partial turn).
   */
  isCancelled?: () => boolean;
}

/** Sticky middleware directive across the turn's phases. The first
 *  non-`continue` verdict (from any phase) wins — same short-circuit
 *  semantics as agent-loop's runPhase per-phase short-circuit, lifted
 *  to a per-turn bubble so the worker can apply the verdict after
 *  commit. beforeTurn nudges are already consumed (synthetic message
 *  injected into THIS turn); we don't bubble them up. */
export type MiddlewareDirective =
  | { kind: "nudge"; reason: string; firedBy: string; message: string; next: import("../../harness-text.js").NoteLeadsTo; metadata?: import("../middlewares/types.js").NudgeMetadata; skipToolDispatch?: boolean }
  | { kind: "abort"; reason: string; firedBy: string; message?: string }
  | { kind: "suspend"; reason: string; firedBy: string; message: string };
