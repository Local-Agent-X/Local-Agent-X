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
import { contextStatusForTokens } from "../../context-manager/status.js";
import { resolveContextWindow } from "../../context-manager/model-windows.js";
import type { AnthropicTransport } from "../../context-manager/effective-window.js";
import { providerSearchEvents } from "./provider-search-events.js";

export interface PumpedEvents {
  events: ServerEvent[];
  terminal: TerminalState | null;
}

export interface EventPump {
  /** Push a ServerEvent into the queue (used by the orchestrator for
   *  events it synthesizes itself, like chat_op_started). */
  push(ev: ServerEvent): void;
  /** Suspend until queue has events OR op reaches terminal. Returns
   *  drained queue + current terminal state. */
  pull(): Promise<PumpedEvents>;
  dispose(): void;
}

/** User-facing wording for a checkpoint that STOPPED. `stopReason` comes from
 *  canonical-loop/checkpoint-stop.ts; the turn-count phrasing is the fallback
 *  for an op that stopped without one (e.g. a relayed pre-upgrade event). */
function checkpointStopPhrase(
  stopReason: string | null,
  stopDetail: string | null,
  maxTurns: number | null,
): { line: string; short: string } {
  switch (stopReason) {
    case "dry-checkpoints":
      return {
        line: "I stopped here: the last stretch of work turned up nothing new, so continuing would just repeat it.",
        short: "Stopped — no new information in the last stretch.",
      };
    case "spend-ceiling":
      return {
        line: `I stopped here to stay inside your spend budget${stopDetail ? ` (${stopDetail})` : ""}. You can raise it in Settings.`,
        short: "Stopped — spend budget reached.",
      };
    case "token-ceiling":
      return {
        line: `I stopped here: this task used up the token budget allowed for it${stopDetail ? ` (${stopDetail})` : ""}. The work so far is saved.`,
        short: "Stopped — this task's token budget is spent.",
      };
    default:
      return maxTurns
        ? {
          line: `I reached the ${maxTurns}-iteration checkpoint.`,
          short: `Checkpoint reached after ${maxTurns} iterations.`,
        }
        : { line: "I reached the iteration checkpoint.", short: "Iteration checkpoint reached." };
  }
}

/** "2 hours", "45 minutes", "1 hour 30 minutes", "12 seconds" — for the
 *  wall-clock notice. */
function humanDuration(ms: number): string {
  if (ms < 60_000) {
    const s = Math.max(1, Math.round(ms / 1000));
    return `${s} second${s === 1 ? "" : "s"}`;
  }
  const totalMin = Math.round(ms / 60_000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  const hours = h > 0 ? `${h} hour${h === 1 ? "" : "s"}` : "";
  const mins = m > 0 ? `${m} minute${m === 1 ? "" : "s"}` : "";
  return [hours, mins].filter(Boolean).join(" ");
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

export function createEventPump(opId: string): EventPump {
  const eventQueue: ServerEvent[] = [];
  let waiter: (() => void) | null = null;
  let terminal: TerminalState | null = null;
  let emittedIterationCheckpoint = false;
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
      const code = (b.code as string | undefined) ?? "error";
      const message = (b.message as string | undefined) ?? "(no message)";
      if (code === "max_turns_exceeded") {
        const maxTurns = message.match(/maxTurns=(\d+)/)?.[1];
        const checkpoint =
          maxTurns
            ? `\n\nI reached the ${maxTurns}-iteration checkpoint, so I stopped here instead of running forever. Say "continue" and I'll pick up from the work already done.`
            : `\n\nI reached the iteration checkpoint, so I stopped here instead of running forever. Say "continue" and I'll pick up from the work already done.`;
        if (!emittedIterationCheckpoint) {
          eventQueue.push({ type: "stream", delta: checkpoint });
          emittedIterationCheckpoint = true;
        }
        eventQueue.push({
          type: "stopped",
          reason: maxTurns
            ? `Paused at ${maxTurns} iterations. Say "continue" to keep going.`
            : `Paused at the iteration checkpoint. Say "continue" to keep going.`,
          debug: `${code}: ${message.slice(0, 240)}`,
          firedBy: "iteration-budget",
        });
        wake();
        return;
      }
      if (code === "aborted") {
        heldAbort = { type: "error", message: `${code}: ${message.slice(0, 240)}` };
        return;
      }
      if (code === "deadline_exceeded") {
        // The interactive wall-clock backstop. With no turn wall this is what
        // a user who walked away comes back to, so it must read like the
        // checkpoint notice — how long it ran, that the work is saved, how to
        // continue — not a raw maxWallTimeMs string. The op still ends
        // `failed` (learnedOutcome aborted); only the wording changes here.
        // The adapter's own "aborted" acknowledgement was already dropped
        // above (ABORT_CAUSE_CODES) — the deadline caused it.
        const elapsedMs = typeof b.elapsedMs === "number" ? b.elapsedMs : null;
        const ranFor = elapsedMs !== null ? ` after ${humanDuration(elapsedMs)}` : "";
        if (!emittedIterationCheckpoint) {
          eventQueue.push({
            type: "stream",
            delta: `\n\nI stopped here${ranFor} — that's the time limit for a single request. The work so far is saved; say "continue" and I'll pick it up from there. You can change or turn off this limit in Settings → AI & Models → Time limit per request.`,
          });
          emittedIterationCheckpoint = true;
        }
        eventQueue.push({
          type: "stopped",
          reason: `Stopped${ranFor} — time limit for one request reached. Say "continue" to keep going.`,
          debug: `${code}: ${message.slice(0, 240)}`,
          firedBy: "wall-clock",
        });
        wake();
        return;
      }
      eventQueue.push({ type: "error", message: `${code}: ${message.slice(0, 240)}` });
      wake();
      return;
    }
    if (event.type === "iteration_checkpoint") {
      const b = (event.body ?? {}) as Record<string, unknown>;
      const maxTurns = typeof b.maxTurns === "number" ? b.maxTurns : null;
      const completedTurns = typeof b.completedTurns === "number" ? b.completedTurns : null;
      const stopReason = typeof b.stopReason === "string" ? b.stopReason : null;
      const stopDetail = typeof b.stopDetail === "string" ? b.stopDetail : null;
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
        });
        wake();
        return;
      }
      // Stopped. Name the real reason when the worker supplied one; the bare
      // count is only meaningful when nothing better is known.
      const because = checkpointStopPhrase(stopReason, stopDetail, maxTurns);
      if (!emittedIterationCheckpoint) {
        eventQueue.push({
          type: "stream",
          delta: `\n\n${because.line} The work so far is saved; say "continue" and I'll pick it up from there.`,
        });
        emittedIterationCheckpoint = true;
      }
      eventQueue.push({
        type: "stopped",
        reason: `${because.short} Say "continue" to keep going.`,
        ...(stopDetail ? { debug: stopDetail.slice(0, 240) } : {}),
        firedBy: "iteration-budget",
      });
      wake();
      return;
    }
    if (event.type === "turn_committed") {
      // The context meter follows the prompt the provider counted for each
      // round. Sized once at send time, it read 0% while a local model's
      // tool rounds ran up to 90% of its window and compacted twice.
      // `transport` is the op's billing lane, stamped by the commit
      // (checkpoint.ts); a pre-stamp event sizes on the subscription lane.
      const ctx = (event.body as { context?: { promptTokens: number; model: string; transport?: AnthropicTransport; compacted: boolean } }).context;
      if (!ctx) return;
      // A window nobody has measured yet is the unloaded-model placeholder
      // (8,192): a first cold round sized against it read "395% critical"
      // (live, 2026-09-28) for a model that then ran at 40,960. Say nothing
      // until a round has a real window; the next one does.
      if (resolveContextWindow(ctx.model).provenance === "floor") return;
      const status = contextStatusForTokens(ctx.promptTokens, ctx.model, ctx.transport ?? "cli");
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

  return {
    push(ev) { eventQueue.push(ev); wake(); },
    async pull() {
      while (eventQueue.length === 0 && terminal === null && !disposed) {
        await new Promise<void>(r => { waiter = r; });
      }
      const events = eventQueue.splice(0, eventQueue.length);
      return { events, terminal };
    },
    dispose() {
      offStream();
      offEvents();
      disposed = true;
      flushHeldAbort();
      wake();
    },
  };
}
