import { existsSync, readFileSync } from "node:fs";
import { atomicWriteFileSync } from "../util/json-store.js";
import { randomBytes } from "node:crypto";

import { appDir, statePath } from "./paths.js";
import type { RateLimiter } from "./rate-limiter.js";
import { type AppState, MAX_ACTIONS_QUEUED, MAX_STATE_SIZE_BYTES, type QueuedAction } from "./types.js";
import { mergeComponentValues } from "../broker-transport/vendor/index.js";
import { createLogger } from "../logger.js";
import type { AuditEntry } from "./types.js";
import { mergeStateChanges, type StateChange, type StateChangesOutcome } from "./state-changes.js";

const logger = createLogger("app-runtime");

type AuditWriter = (appId: string, actor: string, action: string, details?: Record<string, unknown>) => AuditEntry;

export function readState(id: string): AppState | null {
  const p = statePath(id);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, "utf-8")); }
  catch (e) {
    logger.warn(`failed to parse app state ${id}: ${(e as Error).message}`);
    return null;
  }
}

/** The state as its file holds it, or null when it is over the size limit. */
function serializeState(state: AppState): string | null {
  const serialized = JSON.stringify(state, null, 2);
  return serialized.length > MAX_STATE_SIZE_BYTES ? null : serialized;
}

export function writeState(id: string, state: AppState): void {
  const dir = appDir(id);
  if (!existsSync(dir)) return;

  const serialized = serializeState(state);
  if (serialized === null) return;

  atomicWriteFileSync(statePath(id), serialized);
}

export function updateComponentValues(
  id: string,
  values: Record<string, unknown>,
  actor: string,
  limiter: RateLimiter,
  writeAudit: AuditWriter,
  // Optional idempotency key. When the caller (e.g. a phone replaying its
  // offline queue on reconnect) supplies an actionId already recorded in
  // state.appliedActions, the merge is skipped and the current state returned
  // unchanged — replaying a queue applies each action exactly once, never
  // twice. Absent ⇒ today's behavior (always merge), default unchanged.
  actionId?: string,
): { state?: AppState; error?: string; duplicate?: boolean } {
  if (!limiter.check(`state:${id}`)) {
    return { error: "Rate limit exceeded for state updates" };
  }

  const state = readState(id);
  if (!state) return { error: "App not found" };

  // The same merge the phone runs on its offline copy, so a replay lands identically.
  const merged = mergeComponentValues(state, values, actor === "user" ? "user" : "agent", Date.now(), actionId);
  // Already applied — no-op, no version bump, no audit churn.
  if (merged.duplicate) return { state, duplicate: true };
  writeState(id, merged.state);

  writeAudit(id, actor, "state:update", {
    components: Object.keys(values),
    version: merged.state.metadata.version,
    ...(actionId ? { actionId } : {}),
  });

  return { state: merged.state };
}

/**
 * Apply changes that name the versions they were based on (state-changes.ts), all in one
 * file write: a crash leaves every one of them applied and on the applied-actions ledger,
 * or none. The whole request counts once against the rate limit.
 */
export function applyStateChanges(
  id: string,
  changes: readonly StateChange[],
  actor: string,
  limiter: RateLimiter,
  writeAudit: AuditWriter,
): StateChangesOutcome | { error: string; rateLimited?: true } {
  const state = readState(id);
  if (!state) return { error: "App not found" };
  if (!limiter.check(`state:${id}`)) return { error: "Rate limit exceeded for state updates", rateLimited: true };

  const merge = (fits: (next: AppState) => boolean) =>
    mergeStateChanges(state, changes, actor === "user" ? "user" : "agent", Date.now(), fits);
  let merged = merge(() => true);
  // Only a state that came out too large is measured change by change, to find which fit.
  if (merged.state !== state && serializeState(merged.state) === null) merged = merge((next) => serializeState(next) !== null);

  const { state: next, results, current } = merged;
  if (next !== state) {
    writeState(id, next);
    const applied = new Set(results.filter((r) => r.status === "applied").map((r) => r.actionId));
    writeAudit(id, actor, "state:update", {
      components: [...new Set(changes.filter((c) => applied.has(c.actionId)).flatMap((c) => Object.keys(c.values)))],
      version: next.metadata.version,
      actionIds: [...applied],
    });
  }
  return { results, current };
}

export function queueAction(
  id: string,
  action: string,
  target: string | undefined,
  value: unknown,
  actor: string,
  writeAudit: AuditWriter,
): { action?: QueuedAction; error?: string } {
  const state = readState(id);
  if (!state) return { error: "App not found" };

  const queued: QueuedAction = {
    id: `act_${Date.now()}_${randomBytes(4).toString("hex")}`,
    action,
    target,
    value,
    timestamp: Date.now(),
    consumed: false,
  };
  state.actionQueue.push(queued);
  if (state.actionQueue.length > MAX_ACTIONS_QUEUED) state.actionQueue = state.actionQueue.slice(-MAX_ACTIONS_QUEUED);
  state.metadata.lastAgentUpdate = Date.now();
  writeState(id, state);

  writeAudit(id, actor, "action:queue", { action, target });

  return { action: queued };
}

export function consumeActions(id: string, actionIds: string[]): void {
  const state = readState(id);
  if (!state) return;
  const idSet = new Set(actionIds);
  for (const a of state.actionQueue) {
    if (idSet.has(a.id)) a.consumed = true;
  }
  writeState(id, state);
}

export function getPendingActions(id: string): QueuedAction[] {
  const state = readState(id);
  if (!state) return [];
  return state.actionQueue.filter(a => !a.consumed);
}
