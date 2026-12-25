import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { ensureDurableDirectory, fsyncDirectory } from "../persistence/durable-directory.js";
import { processAliveAsRead, readProcessStart } from "../persistence/process-incarnation.js";
import { opDir } from "../ops/event-log.js";
import { tryWithOpLock } from "../ops/op-store.js";

export interface ProcessExecutionClaim {
  schemaVersion: 1;
  opId: string;
  backendId: string;
  targetId: string;
  placementRevision: number;
  token: string;
  pid: number;
  /** The worker's own clock when it started. */
  processStartedAt: string;
  /** The OS's identity for the worker (persistence/process-incarnation.ts): its
   *  pid and start time. Absent on a claim written before it was kept, which
   *  is judged by its pid alone. */
  incarnation?: string;
  heartbeatAt: string;
  ownerKind?: "process";
  containerId?: never;
  containerCreatedAt?: never;
  imageDigest?: never;
}

export interface ContainerExecutionClaim {
  schemaVersion: 1;
  opId: string;
  backendId: string;
  targetId: string;
  placementRevision: number;
  token: string;
  pid: number;
  processStartedAt: string;
  /** A container is asked for by its id; its pid is not one of this machine's. */
  incarnation?: never;
  heartbeatAt: string;
  ownerKind: "container";
  containerId: string;
  containerCreatedAt: string;
  imageDigest: string;
}

export type ExecutionOwnerClaim = ProcessExecutionClaim | ContainerExecutionClaim;

export interface ProcessClaimIdentity {
  opId: string;
  backendId: string;
  targetId: string;
  placementRevision: number;
  token: string;
  pid: number;
  processStartedAt: string;
  ownerKind?: "process" | "container";
  containerId?: string;
  containerCreatedAt?: string;
  imageDigest?: string;
}

export const PROCESS_EXECUTION_CLAIM_FRESH_MS = 30_000;

export interface ProcessClaimLivenessOptions {
  now?: () => number;
  isPidAlive?: (pid: number, incarnation?: string, readSince?: number) => boolean;
  isContainerAlive?: (claim: ContainerExecutionClaim) => boolean;
  inspectContainer?: (claim: ContainerExecutionClaim) => ContainerClaimInspection;
  stopContainer?: (claim: ContainerExecutionClaim) => boolean;
}

export type ContainerClaimInspection = "live" | "dead" | "changed" | "unavailable";
const FUTURE_HEARTBEAT_SKEW_MS = 5_000;

function claimPath(opId: string): string {
  return join(opDir(opId), "process-execution.json");
}

function canonicalIso(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

/** Whether `value` is the shape of an incarnation of `pid`. */
export function isIncarnationOf(pid: number, value: unknown): value is string {
  return typeof value === "string" && value.startsWith(`${pid}:`) && value.length > `${pid}:`.length;
}

export function parseProcessExecutionClaim(value: unknown): ExecutionOwnerClaim {
  const claim = value as Partial<ExecutionOwnerClaim> | null;
  if (!claim || claim.schemaVersion !== 1
    || typeof claim.opId !== "string" || !claim.opId
    || typeof claim.backendId !== "string" || !claim.backendId
    || typeof claim.targetId !== "string" || !claim.targetId
    || !Number.isSafeInteger(claim.placementRevision) || (claim.placementRevision as number) < 1
    || typeof claim.token !== "string" || !claim.token
    || !Number.isSafeInteger(claim.pid) || (claim.pid as number) < 1
    || !canonicalIso(claim.processStartedAt)
    || !canonicalIso(claim.heartbeatAt)) {
    throw new Error("ambiguous process execution claim");
  }
  if (claim.ownerKind === "container") {
    if (typeof claim.containerId !== "string" || !/^[a-f0-9]{64}$/.test(claim.containerId)
      || !canonicalIso(claim.containerCreatedAt)
      || typeof claim.imageDigest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(claim.imageDigest)) {
      throw new Error("ambiguous container execution claim");
    }
  } else if ((claim.ownerKind !== undefined && claim.ownerKind !== "process") || claim.containerId !== undefined
    || claim.containerCreatedAt !== undefined || claim.imageDigest !== undefined) {
    throw new Error("ambiguous process execution claim owner");
  }
  if (claim.incarnation !== undefined && !isIncarnationOf(claim.pid as number, claim.incarnation)) {
    throw new Error("ambiguous process execution claim incarnation");
  }
  return claim as ExecutionOwnerClaim;
}

export function readProcessExecutionClaim(opId: string): ExecutionOwnerClaim | null {
  const path = claimPath(opId);
  if (!existsSync(path)) return null;
  return parseProcessExecutionClaim(JSON.parse(readFileSync(path, "utf8")));
}

/**
 * Tri-state owner evidence. The liveness question splits by what the caller
 * wants to do, and the two takeover-adjacent answers must come from EVIDENCE,
 * not from silence:
 *
 *   "alive"   — existence verified AND the heartbeat is fresh. Safe to
 *               re-attach.
 *   "dead"    — the pid/container is verifiably gone (existence is the proof;
 *               recency is irrelevant), or the heartbeat is stale past the
 *               ten-minute ceiling below. Safe to take over.
 *   "unknown" — the owner still EXISTS but its heartbeat is stale: a starved
 *               worker looks exactly like this. Neither re-attach nor takeover
 *               may act on it — takeover would double-drive an op whose owner
 *               is still executing (the 2026-07-25 lease-death class).
 *
 * A pid another process has since been given reads as gone at once: the claim
 * keeps its owner's incarnation. The ceiling is for what that cannot settle: a
 * claim without one, or a process whose start time may not be read, would
 * otherwise hold an op in "unknown" forever. Ten minutes mirrors MAX_LEASE_DURATION_MS — the longest the lease
 * system itself lets a silent owner run.
 */
export type OwnerEvidence = "alive" | "dead" | "unknown";
export const STALE_OWNER_DEAD_CEILING_MS = 600_000;

export function ownerEvidence(
  claim: ExecutionOwnerClaim,
  options: ProcessClaimLivenessOptions = {},
): OwnerEvidence {
  const now = options.now ?? Date.now;
  const age = now() - Date.parse(claim.heartbeatAt);
  const fresh = age >= -FUTURE_HEARTBEAT_SKEW_MS && age <= PROCESS_EXECUTION_CLAIM_FRESH_MS;
  let exists: boolean;
  if (claim.ownerKind === "container") {
    const inspection = options.isContainerAlive
      ? (options.isContainerAlive(claim) ? "live" : "dead")
      : options.inspectContainer?.(claim) ?? "unavailable";
    exists = inspection === "live";
  } else {
    exists = (options.isPidAlive ?? processAliveAsRead)(claim.pid, claim.incarnation, ownerDoubtedSince(claim, age));
  }
  if (!exists) return "dead";
  if (fresh) return "alive";
  if (age > STALE_OWNER_DEAD_CEILING_MS) return "dead";
  return "unknown";
}

/** When a silent owner became one to doubt: its pid may have been given to
 *  another process since it was last looked at. 0 while it reports. */
function ownerDoubtedSince(claim: ExecutionOwnerClaim, age: number): number {
  return age > PROCESS_EXECUTION_CLAIM_FRESH_MS ? Date.parse(claim.heartbeatAt) + PROCESS_EXECUTION_CLAIM_FRESH_MS : 0;
}

/** Read what ownerEvidence needs to know a process owner by, without blocking.
 *  Without it an owner not looked at yet reads as existing. */
export async function readClaimOwner(claim: ExecutionOwnerClaim, now: number): Promise<void> {
  if (!claim.incarnation) return;
  await readProcessStart(claim.pid, claim.incarnation, ownerDoubtedSince(claim, now - Date.parse(claim.heartbeatAt)));
}

/**
 * A process claim whose heartbeat is later than now, beyond the skew: the clock
 * was set back after its owner wrote it. Its silence cannot be counted from a
 * time that has not come, so it is counted from now, on the claim itself, or
 * the count would start over at every look. An owner that still runs writes its
 * own next heartbeat over it within seconds.
 */
export function countSilenceFromNow(claim: ExecutionOwnerClaim, now: number): ExecutionOwnerClaim {
  if (claim.ownerKind === "container" || Date.parse(claim.heartbeatAt) - now <= FUTURE_HEARTBEAT_SKEW_MS) return claim;
  const heartbeatAt = new Date(now).toISOString();
  heartbeatProcessExecutionClaim(claim, heartbeatAt);
  return { ...claim, heartbeatAt };
}

/** A launch refused because the op's claim still has an owner. Not a failed
 *  launch: the op waits for that owner (execution-owner-wait.ts). */
export class LiveExecutionOwnerError extends Error {
  /** When the claim stops holding the op if its owner stays silent: the last
   *  heartbeat plus the ceiling, in epoch ms. Null while the owner reports. */
  readonly silentUntil: number | null;

  constructor(claim: ExecutionOwnerClaim, evidence: Exclude<OwnerEvidence, "dead">) {
    super("operation already has a live process owner");
    this.name = "LiveExecutionOwnerError";
    this.silentUntil = evidence === "unknown"
      ? Date.parse(claim.heartbeatAt) + STALE_OWNER_DEAD_CEILING_MS
      : null;
  }
}

export function isLiveProcessExecutionClaim(
  claim: ExecutionOwnerClaim,
  options: ProcessClaimLivenessOptions = {},
): boolean {
  return ownerEvidence(claim, options) === "alive";
}

export function checkProcessExecutionRecoveryOwnership(
  opId: string,
  cleanupStale = false,
  options: ProcessClaimLivenessOptions = {},
): "live" | "clear" | "changed" {
  const recorded = readProcessExecutionClaim(opId);
  if (!recorded) return "clear";
  const claim = countSilenceFromNow(recorded, (options.now ?? Date.now)());
  const evidence = ownerEvidence(claim, options);
  if (evidence === "alive") return "live";
  // A stale-but-existing PROCESS owner is starved, not dead — its pid is
  // verifiably alive and cannot be fenced, so a takeover here would leave two
  // owners driving one op. Report "live" (leave alone; retry later). Containers
  // deliberately fall through: their takeover path fences via stopContainer,
  // which makes reclaiming a stale-but-running container safe.
  if (evidence === "unknown" && claim.ownerKind !== "container") return "live";
  if (claim.ownerKind === "container") {
    const inspection = options.inspectContainer?.(claim) ?? "unavailable";
    if (inspection === "changed" || inspection === "unavailable") return "changed";
    if (!cleanupStale) return "clear";
    if (inspection === "live" && (!options.stopContainer || !options.stopContainer(claim))) return "changed";
  }
  if (!cleanupStale) return "clear";
  return removeProcessExecutionClaim(claim) ? "clear" : "changed";
}

function writeProcessExecutionClaim(claim: ExecutionOwnerClaim): void {
  const path = claimPath(claim.opId);
  ensureDurableDirectory(dirname(path));
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(claim), "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  fsyncDirectory(dirname(path));
}

export function claimProcessExecution(claim: ExecutionOwnerClaim): boolean {
  const result = tryWithOpLock(claim.opId, () => {
    if (readProcessExecutionClaim(claim.opId)) return false;
    writeProcessExecutionClaim(claim);
    return true;
  });
  return result.acquired && result.value;
}

export function heartbeatProcessExecutionClaim(
  expected: ProcessClaimIdentity,
  heartbeatAt: string,
): boolean {
  if (!canonicalIso(heartbeatAt)) return false;
  const result = tryWithOpLock(expected.opId, () => {
    const current = readProcessExecutionClaim(expected.opId);
    if (!current || !processClaimMatches(current, expected)) return false;
    writeProcessExecutionClaim({ ...current, heartbeatAt });
    return true;
  });
  return result.acquired && result.value;
}

export function removeProcessExecutionClaim(expected: ProcessClaimIdentity): boolean {
  const path = claimPath(expected.opId);
  const result = tryWithOpLock(expected.opId, () => {
    const current = readProcessExecutionClaim(expected.opId);
    if (!current || !processClaimMatches(current, expected)) return false;
    rmSync(path);
    fsyncDirectory(dirname(path));
    return true;
  });
  return result.acquired && result.value;
}

export function processClaimMatches(
  claim: ExecutionOwnerClaim,
  expected: ProcessClaimIdentity,
): boolean {
  return claim.opId === expected.opId
    && claim.backendId === expected.backendId
    && claim.targetId === expected.targetId
    && claim.placementRevision === expected.placementRevision
    && claim.token === expected.token
    && claim.pid === expected.pid
    && claim.processStartedAt === expected.processStartedAt
    && (claim.ownerKind ?? "process") === (expected.ownerKind ?? "process")
    && claim.containerId === expected.containerId
    && claim.containerCreatedAt === expected.containerCreatedAt
    && claim.imageDigest === expected.imageDigest;
}
