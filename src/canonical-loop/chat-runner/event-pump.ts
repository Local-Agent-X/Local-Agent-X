// Event pump for the chat-runner async generator. Subscribes to the op's
// stream + event bus, buffers ServerEvents in a queue, and exposes a
// pull() that suspends until either events arrive or the op reaches a
// terminal state. Lets the orchestrator drain with a clean
// `while ({events, terminal} = await pump.pull())` loop instead of
// hand-rolling the queue/waiter/terminal dance inline.

import type { ServerEvent } from "../../types.js";
import type { CanonicalEvent, StateChangedBody } from "../types.js";
import { subscribeOpStream, subscribeOpEvents } from "../control-api.js";
import { isTerminalState, type TerminalState } from "../terminal-states.js";
import { keepTurnOrder } from "../turn-order.js";
import { createLogger } from "../../logger.js";
import { measuredContextStatus } from "../../context-manager/status.js";
import type { AnthropicBillingLane } from "../../context-manager/effective-window.js";
import { shownError } from "../public/shown-error.js";
import { providerSearchEvents } from "./provider-search-events.js";
import { checkpointStopNotice, deadlineStopNotice, maxTurnsStopNotice, type StopNotice } from "./stop-notices.js";

const logger = createLogger("canonical-loop.event-pump");

export interface PumpedEvents {
  events: ServerEvent[];
  terminal: TerminalState | null;
}

export interface EventPump {
  /** Push a ServerEvent into the queue (used by the orchestrator for
   *  events it synthesizes itself, like chat_op_started). */
  push(ev: ServerEvent): void;
  /** Suspend until queue has events OR op reaches terminal. Returns
   *  drained queue + current terminal state. What was to be done in the
   *  turn's order (turn-order.ts) is done here, between the events around it,
   *  so a pull stops short of it and the next one does it: the turn is over
   *  at a pull that returns a terminal state and no events. */
  pull(): Promise<PumpedEvents>;
  dispose(): void;
}

/** A `providerRetry` stream marker as the chat's `provider_retry` event, or
 *  null when the chunk carries none (or a malformed one). */
function providerRetryEvent(raw: unknown): Extract<ServerEvent, { type: "provider_retry" }> | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const nums = [r.attempt, r.of, r.waitMs, r.retryAt];
  if (!nums.every((n) => typeof n === "number" && Number.isFinite(n))) return null;
  return {
    type: "provider_retry",
    attempt: r.attempt as number,
    of: r.of as number,
    waitMs: r.waitMs as number,
    retryAt: r.retryAt as number,
    reason: typeof r.reason === "string" ? r.reason : "unknown",
    durable: r.durable === true,
    ...(typeof r.repair === "string" && r.repair.length > 0 ? { repair: r.repair } : {}),
    ...(typeof r.repairId === "string" && r.repairId.length > 0 ? { repairId: r.repairId } : {}),
  };
}

/** `onStepSaved`: what a step of the turn said is in op_messages; told once all of it was pulled. */
export function createEventPump(opId: string, onStepSaved?: () => void): EventPump {
  const eventQueue: Array<ServerEvent | (() => void)> = [];
  let waiter: (() => void) | null = null;
  let terminal: TerminalState | null = null;
  let emittedIterationCheckpoint = false;
  let assistantRowSaved = false;
  // An adapter's `aborted` error report, held back for exactly one event. It
  // is an acknowledgement, not news: whatever aborted the adapter (deadline,
  // cancel, lease loss, a token ceiling, a worker crash) explains itself on
  // the very next event. When that next event is one of the CODED errors the
  // worker emits for the cause (ABORT_CAUSE_CODES), the hold is dropped and
  // only the cause is delivered — the user sees "why", not "aborted" followed
  // by "why". Every other event flushes it unchanged and in order, so nothing
  // else's behaviour moves.
  //
  // A hold must never outlive the pump. When `aborted` is the LAST event the
  // op ever emits (the worker bails on lease loss / a commit fence and never
  // transitions), nothing follows to flush it: pull() hung and dispose()
  // silently dropped the only error the user would ever have seen. So
  // dispose() flushes the hold into the queue, unchanged, and wakes any
  // pending pull() — which then returns instead of waiting forever.
  let heldAbort: ServerEvent | null = null;
  let disposed = false;
  // Worker-emitted error codes that ARE the cause of a preceding adapter
  // `aborted` (worker.ts): the wall clock, the per-op token ceiling, and an
  // uncaught worker exception. Each replaces the held acknowledgement.
  const ABORT_CAUSE_CODES: ReadonlySet<unknown> = new Set(["deadline_exceeded", "max_tokens_exceeded", "worker_exception"]);

  const flushHeldAbort = (): void => {
    if (!heldAbort) return;
    eventQueue.push(heldAbort);
    heldAbort = null;
  };

  const wake = () => {
    if (waiter) {
      const w = waiter;
      waiter = null;
      w();
    }
  };

  const announceStop = (notice: StopNotice): void => {
    if (!emittedIterationCheckpoint) {
      eventQueue.push({ type: "stream", delta: notice.delta, fromApp: true, stopLine: true });
      emittedIterationCheckpoint = true;
    }
    eventQueue.push(notice.stopped);
    wake();
  };

  const offStream = subscribeOpStream(opId, (chunk) => {
    const c = chunk as {
      delta?: string; replace?: boolean; text?: string; reasoning?: boolean;
      stopped?: boolean; reason?: string; debug?: string; firedBy?: string;
      providerRetry?: unknown; providerSearch?: unknown;
    } | null;
    // The provider refused the request and it is about to be re-sent
    // (turn-loop/model-call.ts): a status line, not answer text.
    const retry = providerRetryEvent(c?.providerRetry);
    if (retry) {
      eventQueue.push(retry);
      wake();
      return;
    }
    // The provider searched the web on its own servers (turn-loop/provider-search-record.ts).
    const searched = providerSearchEvents(c?.providerSearch);
    if (searched) {
      eventQueue.push(...searched);
      wake();
      return;
    }
    // Adapter-initiated text replacement (e.g. tool-call-from-text
    // extractor stripping JSON that was already streamed). Forward to
    // the client as a stream event with replace:true so it swaps the
    // bubble's text rather than appending.
    if (c?.replace === true) {
      eventQueue.push({ type: "stream", replace: true, text: c.text ?? "" });
      wake();
      return;
    }
    // Adapter-level early-stop notice (degenerate-output stream guard).
    // The adapter contract has no "stopped" report kind, so the notice rides
    // the op-stream bus as a marker chunk; map it to the same `stopped`
    // ServerEvent shape the iteration-budget path emits below. Consumers
    // that only read delta/replace chunks ignore the marker by invariant.
    if (c?.stopped === true) {
      eventQueue.push({
        type: "stopped",
        reason: typeof c.reason === "string" && c.reason.length > 0 ? c.reason : "Stream stopped early.",
        ...(typeof c.debug === "string" ? { debug: c.debug } : {}),
        ...(typeof c.firedBy === "string" ? { firedBy: c.firedBy } : {}),
      });
      wake();
      return;
    }
    // Live chain-of-thought — a separate rendering lane from answer text.
    if (c?.reasoning === true) {
      const rd = c.delta;
      if (typeof rd === "string" && rd.length > 0) {
        eventQueue.push({ type: "reasoning", delta: rd });
        wake();
      }
      return;
    }
    const delta = c?.delta;
    if (typeof delta !== "string" || delta.length === 0) return;
    eventQueue.push({ type: "stream", delta });
    wake();
  });

  const offEvents = subscribeOpEvents(opId, (event: CanonicalEvent) => {
    const eventCode = event.type === "error"
      ? ((event.body ?? {}) as Record<string, unknown>).code
      : undefined;
    if (heldAbort) {
      if (ABORT_CAUSE_CODES.has(eventCode)) {
        // The cause has arrived; the acknowledgement is redundant. The
        // deadline branch below renders its own notice, the other two fall
        // through to the plain coded error.
        heldAbort = null;
      } else {
        flushHeldAbort();
        wake();
      }
    }
    if (event.type === "state_changed") {
      const body = event.body as StateChangedBody | undefined;
      const to = body?.to;
      if (isTerminalState(to)) {
        terminal = to;
        wake();
      }
      return;
    }
    if (event.type === "error") {
      const b = (event.body ?? {}) as Record<string, unknown>;
      if (b.retried === true) return;
      const code = (b.code as string | undefined) ?? "error";
      const message = (b.message as string | undefined) ?? "(no message)";
      if (code === "max_turns_exceeded") {
        announceStop(maxTurnsStopNotice(message));
        return;
      }
      if (code === "aborted") {
        heldAbort = { type: "error", ...shownError(b) };
        return;
      }
      if (code === "deadline_exceeded") {
        // The adapter's own "aborted" acknowledgement was already dropped
        // above (ABORT_CAUSE_CODES) — the deadline caused it.
        announceStop(deadlineStopNotice(b, message));
        return;
      }
      eventQueue.push({ type: "error", ...shownError(b) });
      wake();
      return;
    }
    if (event.type === "iteration_checkpoint") {
      const b = (event.body ?? {}) as Record<string, unknown>;
      const maxTurns = typeof b.maxTurns === "number" ? b.maxTurns : null;
      const completedTurns = typeof b.completedTurns === "number" ? b.completedTurns : null;
      if (b.continuing === true) {
        // A continuing checkpoint is a CADENCE marker, not a stop. This branch
        // used to `return` and emit nothing at all — which, now that the
        // interactive lane also continues, would leave a user who walked away
        // staring at a transcript that says nothing for hours. Surface the same
        // progress line the background dock shows (session-bridge-observer.ts).
        // Deliberately NOT gated on `emittedIterationCheckpoint`: the cadence
        // repeats, and each pass is fresh news.
        const turns = completedTurns ?? maxTurns;
        eventQueue.push({
          type: "stream",
          delta: `\n\n_Checkpoint saved${turns !== null ? ` after ${turns} turns` : ""} — still working; continuing automatically._\n\n`,
          fromApp: true,
        });
        wake();
        return;
      }
      announceStop(checkpointStopNotice(b, maxTurns));
      return;
    }
    if (event.type === "message_appended") {
      if ((event.body as { role?: string } | undefined)?.role === "assistant") assistantRowSaved = true;
      return;
    }
    if (event.type === "turn_committed") {
      // A step that failed in the middle is committed too, with none of its words.
      if (onStepSaved && assistantRowSaved) { eventQueue.push(onStepSaved); wake(); }
      assistantRowSaved = false;
      // The context meter follows the prompt the provider counted for each
      // round. Sized once at send time, it read 0% while a local model's
      // tool rounds ran up to 90% of its window and compacted twice.
      // `transport` is the op's billing lane, stamped by the commit
      // (checkpoint.ts); a pre-stamp event sizes on the subscription lane.
      const ctx = (event.body as { context?: { promptTokens: number; model: string; transport?: AnthropicBillingLane; compacted: boolean } }).context;
      if (!ctx) return;
      const status = measuredContextStatus(ctx);
      if (!status) return;
      eventQueue.push({
        type: "context_status",
        percentage: status.percentage,
        level: status.level,
        usedTokens: status.usedTokens,
        maxTokens: status.maxTokens,
        compacted: ctx.compacted,
      });
      wake();
      return;
    }
  });

  // Nothing is ahead of it when the runner is waiting for more, or has taken
  // the last there is.
  let takenAll = false;
  const endTurnOrder = keepTurnOrder(opId, (act) => {
    if (takenAll || (waiter && eventQueue.length === 0)) act();
    else eventQueue.push(act);
  });
  // One that throws must not end the turn whose events are being taken out.
  const doQueued = (act: () => void): void => {
    try { act(); } catch (e) { logger.warn(`[event-pump] op ${opId}: ${(e as Error).message}`); }
  };

  /** The events up to the next thing to do; what comes before them is done. */
  const takeEvents = (): ServerEvent[] => {
    const events: ServerEvent[] = [];
    while (eventQueue.length > 0 && !(typeof eventQueue[0] === "function" && events.length > 0)) {
      const next = eventQueue.shift()!;
      if (typeof next === "function") doQueued(next);
      else events.push(next);
    }
    return events;
  };

  return {
    push(ev) { eventQueue.push(ev); wake(); },
    async pull() {
      let events = takeEvents();
      while (events.length === 0 && terminal === null && !disposed) {
        await new Promise<void>(r => { waiter = r; });
        events = takeEvents();
      }
      if (eventQueue.length > 0) return { events, terminal: null };
      takenAll = terminal !== null && events.length === 0;
      return { events, terminal };
    },
    dispose() {
      offStream();
      offEvents();
      endTurnOrder();
      disposed = true;
      flushHeldAbort();
      wake();
      // Never lost: a runner that stopped early leaves the rest in the queue.
      for (const left of eventQueue.splice(0)) {
        if (typeof left === "function") doQueued(left);
        else eventQueue.push(left);
      }
    },
  };
}
