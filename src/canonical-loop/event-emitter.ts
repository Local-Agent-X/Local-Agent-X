/**
 * Canonical event emitter (PRD §12).
 *
 * Single seam through which the loop writes a canonical event:
 *   1. Append-only persist via store.appendCanonicalEvent (assigns per-op
 *      monotonic seq, writes to canonical-events.jsonl).
 *   2. Publish on the in-process bus channel `op_events:{op_id}`.
 *
 * Stream chunks (PRD §12 "stream chunks are bus-only and ephemeral") are
 * published through publishStreamChunk. A process worker persists them before
 * the parent projects them onto that same bus.
 *
 * Hard rule: callers other than canonical-loop modules must NOT use this —
 * adapters/workers go through their own contract surface, public control
 * APIs use signal columns (Issue 05+).
 */
import { appendCanonicalEvent, appendCanonicalEventStrict } from "./store.js";
import { getBus, eventsChannel, streamChannel } from "./bus.js";
import { recordSoakEvent, recordStreamChunk } from "./soak-metrics.js";
import { recordCanonicalEvent as bridgeRecord } from "./session-bridge-observer.js";
import { recordCostEvent } from "./cost-recording.js";
import { recordAppTokenEvent } from "./app-token-meter.js";
import { recordRunEvent } from "./run-observer.js";
import { recordTrashScopeEvent } from "./trash-scope-observer.js";
import { recordVerificationTrigger } from "./verification-trigger.js";
import type { CanonicalEvent, CanonicalEventType, ErrorEventBody } from "./types.js";
import { publishProcessRelayOutput } from "./process-relay-output.js";

/** An `error` has its own signature, so none is written without words for others. */
export function emit(opId: string, type: "error", body: ErrorEventBody): CanonicalEvent;
export function emit(opId: string, type: Exclude<CanonicalEventType, "error">, body?: Record<string, unknown> | null): CanonicalEvent;
export function emit(
  opId: string,
  type: CanonicalEventType,
  body: Record<string, unknown> | null = null,
): CanonicalEvent {
  const event = appendCanonicalEvent(opId, type, body);
  if (!publishProcessRelayOutput("canonical-event", event)) projectCanonicalEvent(event);
  return event;
}

export function emitStrict(
  opId: string,
  type: Exclude<CanonicalEventType, "error">,
  body: Record<string, unknown> | null = null,
): CanonicalEvent {
  const event = appendCanonicalEventStrict(opId, type, body);
  if (!publishProcessRelayOutput("canonical-event", event)) projectCanonicalEvent(event);
  return event;
}

export function publishStreamChunk(opId: string, chunk: unknown): void {
  if (publishProcessRelayOutput("stream-chunk", chunk)) return;
  projectStreamChunk(opId, chunk);
}

/** Parent-side projection for a durably relayed stream chunk. */
export function projectStreamChunk(opId: string, chunk: unknown): void {
  getBus().publish(streamChannel(opId), chunk);
  recordStreamChunk(opId);
}

/** Parent-side projection for a durably relayed canonical event. */
export function projectCanonicalEvent(
  event: CanonicalEvent,
  nonBrowserOnly = false,
  sessionId?: string,
): void {
  getBus().publish(eventsChannel(event.opId), event);
  recordSoakEvent(event);
  recordTrashScopeEvent(event, sessionId); // must run BEFORE bridgeRecord: its terminal branch releases the op↔session binding
  recordVerificationTrigger(event, sessionId); // same ordering constraint: needs the live op↔session binding
  if (nonBrowserOnly) {
    if (sessionId) bridgeRecord(event, "non-browser", sessionId);
    else bridgeRecord(event, "non-browser");
  } else if (sessionId) bridgeRecord(event, "all", sessionId);
  else bridgeRecord(event);
  recordCostEvent(event);
  recordAppTokenEvent(event);
  recordRunEvent(event);
}

// Per-op dedup ledger for `error` events. Bug 2026-05-24: a single
// loop-detection abort surfaced as two identical "middleware-abort" bubbles
// in the IDE chat. Keying by (code, message) lets distinct errors (e.g.
// `stalled` then a later `worker_exception`) still surface while collapsing
// repeat emits of the same condition.
const EMITTED_ERRORS = new Map<string, Set<string>>();

export function emitErrorOnce(
  opId: string,
  body: ErrorEventBody,
): CanonicalEvent | null {
  const key = `${body.code}|${body.message}`;
  let bucket = EMITTED_ERRORS.get(opId);
  if (!bucket) {
    bucket = new Set();
    EMITTED_ERRORS.set(opId, bucket);
  }
  if (bucket.has(key)) return null;
  bucket.add(key);
  return emit(opId, "error", body);
}

export function clearEmittedErrorsForOp(opId: string): void {
  EMITTED_ERRORS.delete(opId);
}

export function _resetEmittedErrors(): void {
  EMITTED_ERRORS.clear();
}
