import { createHash } from "node:crypto";
import {
  computeDurableRecordMac,
  verifyDurableRecordMac,
} from "../app-runtime/audit-signing.js";
import type { ServerEvent } from "../types.js";
import type { ExecutionOwnerClaim } from "./process-execution-claim.js";
import type { CanonicalEvent } from "./types.js";

export const PROCESS_RELAY_SCHEMA_VERSION = 1;
const GENERATION_DOMAIN = "canonical-process-relay-generation-v1";
const RECORD_DOMAIN = "canonical-process-relay-record-v1";

export type ProcessRelayKind = "canonical-event" | "stream-chunk" | "session-event";
export type ProcessRelayTarget = "canonical-core" | "session-observer" | "browser-render";

export interface ProcessRelayGeneration {
  schemaVersion: 1;
  generationId: string;
  opId: string;
  backendId: string;
  targetId: string;
  placementRevision: number;
  token: string;
  pid: number;
  processStartedAt: string;
  ownerKind?: "container";
  containerId?: string;
  containerCreatedAt?: string;
  imageDigest?: string;
  sessionId: string;
  createdAt: string;
}

export interface SealedProcessRelayGeneration {
  generation: ProcessRelayGeneration;
  mac: string;
}

export interface ProcessRelayRecord {
  schemaVersion: 1;
  generationId: string;
  cursor: number;
  deliveryId: string;
  kind: ProcessRelayKind;
  targets: ProcessRelayTarget[];
  payload: unknown;
  previousMac: string;
  mac: string;
}

export interface ProcessRelayNotice {
  type: "process-relay";
  opId: string;
  generationId: string;
  cursor: number;
}

export interface ProcessRelayBrowserDelivery {
  type: "process_relay_delivery";
  opId: string;
  sessionId: string;
  generationId: string;
  cursor: number;
  deliveryId: string;
  scope: "global" | "session" | "mixed";
  ackRequired?: boolean;
  events: ServerEvent[];
  eventIds: string[];
}

export interface ProcessRelayBrowserAck {
  type: "process_relay_ack";
  opId: string;
  sessionId: string;
  generationId: string;
  cursor: number;
  deliveryId: string;
}

// Session-scoped ServerEvent discriminators the relay is allowed to carry.
// Hand-maintained mirror of the ServerEvent union in ../types/server-events.ts
// — that file is the SOURCE OF TRUTH; a new session-scoped variant must be
// added there first and then listed here, or the relay silently rejects it as
// "unsupported". Exported so src/types/server-events.test.ts can fail the
// build when the two drift apart.
export const SESSION_EVENT_TYPES = new Set<string>([
  "stream", "reasoning", "tool_start", "tool_progress", "tool_end", "usage",
  "done", "stopped", "error", "secret_request", "secrets_request", "sign_in_request",
  "approval_requested", "approval_timeout", "approval_resolved", "delete_notice", "file_changes", "review_notice", "code_handoff", "mockup_edit_request", "learning_notice", "context_status",
  "visual", "bg_op_queued", "bg_op_queue_reordered", "bg_op_started",
  "bg_op_progress", "bg_op_completed", "bg_op_nudge", "reply_note", "av_blocked_warning",
  "worker_stream", "worker_done", "chat_op_started", "inject_queued",
  "inject_consumed", "plan_mode_changed", "tool_chip", "op_heartbeat", "user_message", "message_accepted", "send_now_result",
  "turn_provider", "prepare_progress", "provider_retry",
]);
const CANONICAL_EVENT_TYPES = new Set<string>([
  "state_changed", "turn_started", "turn_committed", "iteration_checkpoint",
  "tool_started", "tool_finished", "message_appended", "redirect_received",
  "redirect_applied", "pause_requested", "resume_requested", "approval_requested",
  "approval_resolved", "cancel_requested", "lease_acquired", "lease_lost", "error",
  "middleware_fired",
]);

export function createRelayGeneration(
  claim: ExecutionOwnerClaim,
  sessionId: string,
  createdAt = new Date().toISOString(),
): SealedProcessRelayGeneration {
  if (!sessionId) throw new Error("process relay session identity is missing");
  const containerIdentity = claim.ownerKind === "container"
    ? `\0${claim.containerId}\0${claim.containerCreatedAt}\0${claim.imageDigest}` : "";
  const identity = `${claim.opId}\0${claim.backendId}\0${claim.targetId}\0${claim.placementRevision}\0${claim.token}\0${claim.pid}\0${claim.processStartedAt}${containerIdentity}\0${sessionId}`;
  const generation: ProcessRelayGeneration = {
    schemaVersion: PROCESS_RELAY_SCHEMA_VERSION,
    generationId: createHash("sha256").update(identity).digest("hex"),
    opId: claim.opId,
    backendId: claim.backendId,
    targetId: claim.targetId,
    placementRevision: claim.placementRevision,
    token: claim.token,
    pid: claim.pid,
    processStartedAt: claim.processStartedAt,
    ...(claim.ownerKind === "container" ? {
      ownerKind: claim.ownerKind,
      containerId: claim.containerId,
      containerCreatedAt: claim.containerCreatedAt,
      imageDigest: claim.imageDigest,
    } : {}),
    sessionId,
    createdAt,
  };
  return { generation, mac: computeDurableRecordMac(GENERATION_DOMAIN, stableStringify(generation)) };
}

export function verifyRelayGeneration(value: unknown): SealedProcessRelayGeneration {
  const sealed = value as Partial<SealedProcessRelayGeneration> | null;
  const generation = sealed?.generation as Partial<ProcessRelayGeneration> | undefined;
  if (!generation || generation.schemaVersion !== 1 || !isHex(generation.generationId)
    || !nonEmpty(generation.opId) || !nonEmpty(generation.backendId) || !nonEmpty(generation.targetId)
    || !Number.isSafeInteger(generation.placementRevision) || (generation.placementRevision as number) < 1
    || !nonEmpty(generation.token) || !Number.isSafeInteger(generation.pid) || (generation.pid as number) < 1
    || !canonicalIso(generation.processStartedAt) || !validContainerGeneration(generation)
    || !nonEmpty(generation.sessionId)
    || !canonicalIso(generation.createdAt) || !nonEmpty(sealed?.mac)
    || !verifyDurableRecordMac(GENERATION_DOMAIN, stableStringify(generation), sealed.mac as string)) {
    throw new Error("process relay generation integrity check failed");
  }
  return sealed as SealedProcessRelayGeneration;
}

function validContainerGeneration(generation: Partial<ProcessRelayGeneration>): boolean {
  if (generation.ownerKind === "container") {
    return typeof generation.containerId === "string" && /^[a-f0-9]{64}$/.test(generation.containerId)
      && canonicalIso(generation.containerCreatedAt)
      && typeof generation.imageDigest === "string" && /^sha256:[a-f0-9]{64}$/.test(generation.imageDigest);
  }
  return generation.ownerKind === undefined && generation.containerId === undefined
    && generation.containerCreatedAt === undefined && generation.imageDigest === undefined;
}

export function createRelayRecord(
  generation: ProcessRelayGeneration,
  cursor: number,
  kind: ProcessRelayKind,
  payload: unknown,
  previousMac: string,
): ProcessRelayRecord {
  payload = withoutUndefinedFields(payload);
  validateRelayPayload(kind, payload, generation.opId);
  if (!Number.isSafeInteger(cursor) || cursor < 1) throw new Error("invalid process relay cursor");
  const targets = relayTargets(kind);
  const unsigned = {
    schemaVersion: 1 as const,
    generationId: generation.generationId,
    cursor,
    deliveryId: `${generation.generationId}:${cursor}`,
    kind,
    targets,
    payload,
    previousMac,
  };
  return { ...unsigned, mac: computeDurableRecordMac(RECORD_DOMAIN, stableStringify(unsigned)) };
}

export function verifyRelayRecord(
  value: unknown,
  generation: ProcessRelayGeneration,
  expectedCursor: number,
  previousMac: string,
): ProcessRelayRecord {
  const record = value as Partial<ProcessRelayRecord> | null;
  if (!record || record.schemaVersion !== 1 || record.generationId !== generation.generationId
    || record.cursor !== expectedCursor || record.deliveryId !== `${generation.generationId}:${expectedCursor}`
    || !isRelayKind(record.kind) || record.previousMac !== previousMac || !isHex(record.mac)
    || !Array.isArray(record.targets) || !sameTargets(record.targets, record.kind)) {
    throw new Error("non-contiguous process relay record");
  }
  const { mac, ...unsigned } = record;
  if (!verifyDurableRecordMac(RECORD_DOMAIN, stableStringify(unsigned), mac)) {
    throw new Error("process relay record integrity check failed");
  }
  validateRelayPayload(record.kind, record.payload, generation.opId);
  return record as ProcessRelayRecord;
}

export function validateRelayPayload(kind: ProcessRelayKind, payload: unknown, opId: string): void {
  assertJsonValue(payload, 0);
  if (kind === "canonical-event") {
    const event = payload as Partial<CanonicalEvent> | null;
    if (!event || event.opId !== opId || !Number.isSafeInteger(event.seq)
      || (event.seq as number) < 0 || typeof event.type !== "string"
      || !CANONICAL_EVENT_TYPES.has(event.type) || !canonicalIso(event.ts)) {
      throw new Error("invalid canonical relay payload");
    }
  } else if (kind === "session-event") {
    const type = (payload as Partial<ServerEvent> | null)?.type;
    if (typeof type !== "string" || !SESSION_EVENT_TYPES.has(type)) {
      throw new Error("unsupported process relay session event");
    }
  }
}

export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => `${JSON.stringify(key)}:${stableStringify(child)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function isRelayKind(value: unknown): value is ProcessRelayKind {
  return value === "canonical-event" || value === "stream-chunk" || value === "session-event";
}

function sameTargets(value: unknown[], kind: ProcessRelayKind): boolean {
  const expected = relayTargets(kind);
  return value.length === expected.length && value.every((item, index) => item === expected[index]);
}

function relayTargets(kind: ProcessRelayKind): ProcessRelayTarget[] {
  if (kind === "stream-chunk") return ["canonical-core"];
  if (kind === "session-event") return ["session-observer", "browser-render"];
  return ["canonical-core", "session-observer", "browser-render"];
}

/**
 * The payload as JSON would carry it: an object field whose value is
 * `undefined` is absent, as `JSON.stringify` and the browser read it. Events
 * build optional fields that way (`read`'s `metadata.truncated` when the file
 * was not cut), and refusing them failed every such tool call in a worker
 * process (2026-12-12). Anything else that is not JSON data is still refused.
 */
function withoutUndefinedFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutUndefinedFields);
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([, child]) => child !== undefined)
    .map(([key, child]) => [key, withoutUndefinedFields(child)]));
}

/** `path` names where in the payload a refused value sits, so the error says which field to fix. */
function assertJsonValue(value: unknown, depth: number, path = "payload"): void {
  if (depth > 24) throw new Error("process relay payload is too deeply nested");
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (Array.isArray(value)) { value.forEach((item, i) => assertJsonValue(item, depth + 1, `${path}[${i}]`)); return; }
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error(`process relay payload is not plain JSON: ${path} is ${describeValue(value)}`);
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) assertJsonValue(child, depth + 1, `${path}.${key}`);
}

function describeValue(value: unknown): string {
  if (value === undefined) return "undefined";
  if (typeof value === "number") return String(value);
  if (typeof value !== "object" || value === null) return typeof value;
  return `a ${Object.getPrototypeOf(value)?.constructor?.name ?? "null-prototype"} object`;
}

function canonicalIso(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

function nonEmpty(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
function isHex(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/.test(value); }
