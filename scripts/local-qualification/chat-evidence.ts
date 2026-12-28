import type { ChatResult } from "./types.js";

export const MARKER = "LAX_QUALIFICATION_CONTINUITY_7F31";
export const READ_NONCE = "LAX_QUALIFICATION_READ_8C42";
const FORBIDDEN_CONTROL_EVENTS = new Set([
  "approval_requested",
  "approval_resolved",
  "approval_timeout",
  "secret_request",
  "secrets_request",
]);
const KNOWN_EVENT_TYPES = new Set([
  "stream", "reasoning", "tool_start", "tool_progress", "tool_end", "usage", "done", "stopped", "error",
  "secret_request", "secrets_request", "approval_requested", "approval_timeout", "approval_resolved",
  "context_status", "visual", "bg_op_queued", "bg_op_queue_reordered", "bg_op_started", "bg_op_progress",
  "bg_op_completed", "bg_op_nudge", "av_blocked_warning", "worker_stream", "worker_done", "chat_op_started",
  "inject_queued", "inject_consumed", "plan_mode_changed", "tool_chip", "op_heartbeat",
  "prepare_progress", "turn_provider", "provider_retry",
]);
/** A call waiting for the local model's one slot, which background work holds
 *  (reportSlotWait, canonical-loop/adapters/openai-compat/stream-once.ts). */
const SLOT_WAIT_REASONS: ReadonlySet<unknown> = new Set(["local_gpu_busy_build", "local_gpu_busy", "local_model_reading"]);
const INVALID_SSE_MESSAGE = "qualification received invalid SSE data";
const PROVIDER_FAILED_MESSAGE = "the model's provider failed a call during qualification";
const CONTEXT_LEVELS: ReadonlySet<unknown> = new Set(["ok", "warning", "compact", "critical", "emergency"]);

export type QualificationChatKind = "baseline" | "workspace-read" | "history" | "continuity";

export function qualificationPrompt(kind: QualificationChatKind): string {
  return {
    baseline: `Remember ${MARKER}. Reply with exactly READY.`,
    "workspace-read": "Use the read tool on workspace/qualification-note.txt. Then reply with exactly the file contents you read, without line numbers or explanation.",
    history: `Keep remembering ${MARKER}. Reply with exactly ACK.`,
    continuity: "From the earlier compacted context, reply with the exact continuity marker and nothing else.",
  }[kind];
}

export function chatEvidence(events: Array<Record<string, unknown>>): ChatResult {
  const text = events.filter((event) => event.type === "stream" && typeof event.delta === "string")
    .map((event) => String(event.delta)).join("");
  const starts = events.filter((event) => event.type === "tool_start" && event.toolName === "read");
  const ends = events.filter((event) => event.type === "tool_end" && event.toolName === "read");
  const startIndex = events.indexOf(starts[0]);
  const endIndex = events.indexOf(ends[0]);
  const doneIndices = events.flatMap((event, index) => event.type === "done" ? [index] : []);
  const doneIndex = doneIndices[0] ?? -1;
  const exactReadResult = `1\t${READ_NONCE}\n2\t`;
  const lifecycle = starts.length === 1 && ends.length === 1
    && endIndex === startIndex + 1
    && isToolStart(starts[0])
    && isToolEnd(ends[0], String(starts[0].toolCallId), exactReadResult);
  // The model call before the read and each one after it may first wait for the
  // slot. A well-formed notice of that cannot carry the nonce.
  const opened = events.findIndex(isChatOperationStarted);
  const prelude = events.slice(0, startIndex).filter((event, index) => index < opened || !isSlotWait(event));
  const validPrelude = isContextStatus(prelude[0])
    && (
      (prelude.length === 2 && isChatOperationStarted(prelude[1]))
      || (prelude.length === 3 && isTurnProvider(prelude[1]) && isChatOperationStarted(prelude[2]))
    )
    && !containsNonce(events.slice(0, endIndex));
  // The context meter updates after each committed round; a well-formed
  // status carries only numbers and a level, so it cannot carry the nonce.
  const continuation = events.slice(endIndex + 1, doneIndex).filter((event) => !isContextStatus(event) && !isSlotWait(event));
  const validContinuation = continuation.length > 0
    && continuation.every(isAppendStream);
  const readContinuation = validContinuation
    ? continuation.map((event) => String(event.delta)).join("")
    : "";
  const exactReadContinuation = lifecycle
    && validPrelude
    && doneIndices.length === 1
    && doneIndex === events.length - 1
    && isDone(events[doneIndex])
    && validContinuation
    && readContinuation.replaceAll("\r\n", "\n").trim() === READ_NONCE;
  return {
    done: events.some((event) => event.type === "done"),
    hasText: text.trim().length > 0,
    errorEvents: events.filter((event) => event.type === "error").length,
    safeReadLifecycle: lifecycle,
    forbiddenControlEvents: events.filter((event) => FORBIDDEN_CONTROL_EVENTS.has(String(event.type))).length,
    readNonceSeen: exactReadContinuation,
    continuityMarkerSeen: text.includes(MARKER),
  };
}

function isContextStatus(event: Record<string, unknown>): boolean {
  return hasExactOwnKeys(event, ["type", "percentage", "level", "usedTokens", "maxTokens", "compacted"])
    && event.type === "context_status"
    && isNonnegativeInteger(event.percentage)
    && CONTEXT_LEVELS.has(event.level)
    && isNonnegativeInteger(event.usedTokens)
    && isPositiveInteger(event.maxTokens)
    && typeof event.compacted === "boolean";
}

// The exact notice of a wait: nothing was refused, so it is the first try of one
// and sent without a delay. Any other `provider_retry` is a provider failing.
function isSlotWait(event: Record<string, unknown>): boolean {
  return hasExactOwnKeys(event, ["type", "attempt", "of", "waitMs", "retryAt", "reason", "durable"])
    && event.type === "provider_retry"
    && event.attempt === 1
    && event.of === 1
    && event.waitMs === 0
    && isPositiveInteger(event.retryAt)
    && SLOT_WAIT_REASONS.has(event.reason)
    && event.durable === false;
}

// `startedAt` is when the turn began, in epoch ms (the chat's status-line
// clock, canonical-loop/chat-runner.ts).
function isChatOperationStarted(event: Record<string, unknown>): boolean {
  return hasExactOwnKeys(event, ["type", "opId", "startedAt"])
    && event.type === "chat_op_started"
    && isNonemptyString(event.opId)
    && isNonnegativeInteger(event.startedAt);
}

function isTurnProvider(event: Record<string, unknown>): boolean {
  return hasExactOwnKeys(event, ["type", "provider", "model", "rerouted"])
    && event.type === "turn_provider"
    && isNonemptyString(event.provider)
    && isNonemptyString(event.model)
    && typeof event.rerouted === "boolean";
}

// `args` is exactly what the model asked for: the server's `_` stamps (its
// session, its event sink) are the dispatcher's channel to the tool and never
// ride an event (tool-execution/internal-args.ts).
function isToolStart(event: Record<string, unknown>): boolean {
  // The exact fields the server puts on a tool_start (tool-execution/resolve-tool.ts).
  // `startedAt` is when the call began, in epoch ms.
  if (!hasExactOwnKeys(event, ["type", "toolName", "toolCallId", "args", "riskLevel", "context", "requiresApproval", "startedAt"])) return false;
  if (!isPlainRecord(event.args) || !hasExactOwnKeys(event.args, ["path"])) return false;
  if (typeof event.startedAt !== "number" || !Number.isFinite(event.startedAt) || event.startedAt <= 0) return false;
  return event.type === "tool_start"
    && event.toolName === "read"
    && isNonemptyString(event.toolCallId)
    && event.args.path === "workspace/qualification-note.txt"
    && event.riskLevel === "low"
    && event.context === "Read file: qualification-note.txt"
    && event.requiresApproval === false;
}

function isToolEnd(event: Record<string, unknown>, callId: string, result: string): boolean {
  if (!hasExactOwnKeys(event, ["type", "toolName", "toolCallId", "result", "allowed", "status", "metadata"])) return false;
  if (!isPlainRecord(event.metadata)
    || !hasExactOwnKeys(event.metadata, ["path", "bytes", "total_lines", "lines_shown"])) return false;
  return event.type === "tool_end"
    && event.toolName === "read"
    && event.toolCallId === callId
    && event.result === result
    && event.allowed === true
    && event.status === "ok"
    && isQualificationNotePath(event.metadata.path)
    && event.metadata.bytes === 28
    && event.metadata.total_lines === 2
    && event.metadata.lines_shown === 2;
}

function isAppendStream(event: Record<string, unknown>): boolean {
  return hasExactOwnKeys(event, ["type", "delta"])
    && event.type === "stream"
    && typeof event.delta === "string";
}

// A done may carry the workspace files the reply names (workspace/named-files.ts):
// a list of exact { path, name, kind } records, each a /files address. Nothing
// else rides along, and nothing in it may carry the read nonce.
function isTurnFiles(value: unknown): boolean {
  return Array.isArray(value) && !containsNonce(value) && value.every((ref) => isPlainRecord(ref)
    && hasExactOwnKeys(ref, ["path", "name", "kind"])
    && typeof ref.path === "string" && ref.path.startsWith("/files/")
    && typeof ref.name === "string"
    && (ref.kind === "image" || ref.kind === "video" || ref.kind === "file"));
}

function isDone(event: Record<string, unknown> | undefined): boolean {
  const keys = event !== undefined && Object.hasOwn(event, "files") ? ["type", "usage", "files"] : ["type", "usage"];
  if (!event || !hasExactOwnKeys(event, keys) || !isPlainRecord(event.usage)) return false;
  if (keys.length === 3 && !isTurnFiles(event.files)) return false;
  if (!hasExactOwnKeys(event.usage, ["promptTokens", "completionTokens", "totalTokens"])) return false;
  return event.type === "done"
    && isNonnegativeInteger(event.usage.promptTokens)
    && isNonnegativeInteger(event.usage.completionTokens)
    && event.usage.totalTokens === Number(event.usage.promptTokens) + Number(event.usage.completionTokens);
}

function hasExactOwnKeys(event: Record<string, unknown>, keys: string[]): boolean {
  if (!isPlainRecord(event)) return false;
  const actual = Reflect.ownKeys(event);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(event, key));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.getPrototypeOf(value) === Object.prototype;
}

function containsNonce(value: unknown, seen = new Set<object>()): boolean {
  if (typeof value === "string") return value.includes(READ_NONCE);
  if (typeof value !== "object" || value === null || seen.has(value)) return false;
  seen.add(value);
  return Reflect.ownKeys(value).some((key) => (
    (typeof key === "string" && key.includes(READ_NONCE))
    || containsNonce(Reflect.get(value, key), seen)
  ));
}

function isNonemptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isQualificationNotePath(value: unknown): boolean {
  return typeof value === "string" && /[\\/]qualification-note\.txt$/.test(value);
}

function parseSseFrame(frame: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const line of frame.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).replace(/^ /, "");
    try {
      const parsed: unknown = JSON.parse(payload);
      if (!isPlainRecord(parsed) || typeof parsed.type !== "string" || !KNOWN_EVENT_TYPES.has(parsed.type)) {
        events.push({ type: "error", message: INVALID_SSE_MESSAGE });
      } else if (parsed.type === "provider_retry" && !isSlotWait(parsed)) {
        events.push({ type: "error", message: PROVIDER_FAILED_MESSAGE });
      } else {
        events.push(parsed);
      }
    } catch {
      events.push({ type: "error", message: INVALID_SSE_MESSAGE });
    }
  }
  return events;
}

const FRAME_BOUNDARY = /\r?\n\r?\n/;

/**
 * Reads SSE frames as they arrive. `stop` is consulted after every event; once
 * it returns true the body is cancelled so a wandering turn ends at the
 * caller's cap instead of the wall clock.
 */
export async function readSseUntil(
  response: Response,
  stop: (event: Record<string, unknown>) => boolean,
): Promise<{ events: Array<Record<string, unknown>>; stopped: boolean }> {
  const events: Array<Record<string, unknown>> = [];
  if (!response.body) return { events, stopped: false };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let stopped = false;
  const consume = (frame: string): void => {
    for (const event of parseSseFrame(frame)) {
      if (stopped) return;
      events.push(event);
      if (stop(event)) stopped = true;
    }
  };
  try {
    while (!stopped) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (let match = FRAME_BOUNDARY.exec(buffer); match && !stopped; match = FRAME_BOUNDARY.exec(buffer)) {
        consume(buffer.slice(0, match.index));
        buffer = buffer.slice(match.index + match[0].length);
      }
    }
    if (!stopped) consume(buffer + decoder.decode());
  } finally {
    if (stopped) await reader.cancel().catch(() => {});
    else reader.releaseLock();
  }
  return { events, stopped };
}

export async function readSse(response: Response): Promise<Array<Record<string, unknown>>> {
  return (await readSseUntil(response, () => false)).events;
}
