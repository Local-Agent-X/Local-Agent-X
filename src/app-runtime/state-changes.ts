/**
 * Changes to an app's values that say what they were based on, and are refused when the
 * value has moved on since (POST /api/apps/<id>/state/changes). A phone that sends an
 * edit made on its own copy uses this, so it can send at once without writing over
 * something newer on the desktop.
 *
 * A value's version is a fingerprint of the value itself, so nothing is stored beside it:
 * state saved before versions existed has them, a data folder restored from a backup or
 * edited by hand has the right ones, and a crash cannot separate a value from its version.
 * A value set back to what it was has its old version back, which is right: whoever
 * changes it from there has seen what they replace. Callers treat it as opaque.
 *
 * Pure: state-store.ts reads and writes the file.
 */
import { createHash } from "node:crypto";
import { mergeComponentValues } from "../broker-transport/vendor/index.js";
import { RESERVED_KEYS, usesReservedKey } from "../util/reserved-keys.js";
import type { AppState } from "./types.js";

/** Most changes one request may carry. */
export const MAX_STATE_CHANGES = 100;

/** One edit: all of its values are written, or none. */
export interface StateChange {
  /** Applied once, however often it is sent, while the app remembers it: the last
   *  MAX_APPLIED_ACTIONS (500) ids applied. Sent again after that, it is a new change, which
   *  `base` alone holds back. One that was refused may be sent again. */
  actionId: string;
  values: Record<string, unknown>;
  /** For every key in `values`, the version the edit was made on; null when there was no value. */
  base: Record<string, string | null>;
  /** `values` uses a key no data may have, at some depth. */
  reservedKey?: true;
}

/** `duplicate`: applied by an earlier request. `conflict`: a value it changes is no longer
 *  the one it was based on. `too_large`: the app's state would pass its size limit.
 *  `reserved_key`: a key in its values, at any depth, is `__proto__`, `constructor` or
 *  `prototype`, which are never stored; sent again as it is, it is refused again. */
export type StateChangeStatus = "applied" | "duplicate" | "conflict" | "too_large" | "reserved_key";

export interface StateChangesOutcome {
  /** One per change, in the order sent. */
  results: Array<{ actionId: string; status: StateChangeStatus }>;
  /** Every key the changes name, less the reserved ones, as it is after them. `version` is null when there is no
   *  value. `value` is there when a change naming the key was not `applied` now, since
   *  the caller may not have what the desktop holds. */
  current: Record<string, { version: string | null; value?: unknown }>;
}

function versionOfValue(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value) ?? "").digest("base64url").slice(0, 27);
}

function versionAt(values: Record<string, unknown>, key: string): string | null {
  return Object.hasOwn(values, key) ? versionOfValue(values[key]) : null;
}

/** An app's state as it is read by its callers: with the version of each value. */
export function withValueVersions(state: AppState): AppState & { valueVersions: Record<string, string> } {
  const valueVersions = Object.fromEntries(Object.entries(state.componentValues ?? {}).map(([k, v]) => [k, versionOfValue(v)]));
  return { ...state, valueVersions };
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

function parseChange(raw: unknown, at: number): StateChange | string {
  if (!isRecord(raw)) return `changes[${at}] must be an object`;
  const { actionId, values, base } = raw;
  if (typeof actionId !== "string" || actionId === "") return `changes[${at}].actionId is required`;
  if (!isRecord(values) || !isRecord(base)) return `changes[${at}] needs values and base objects`;
  if (usesReservedKey(values)) return { actionId, values, base: {}, reservedKey: true };
  const bases: Record<string, string | null> = {};
  for (const key of Object.keys(values)) {
    const version = Object.hasOwn(base, key) ? base[key] : undefined;
    if (version !== null && typeof version !== "string") return `changes[${at}].base must name the version of "${key}", or null for none`;
    bases[key] = version;
  }
  return { actionId, values, base: bases };
}

/** The body `{ changes: [...] }`, or what is wrong with it. A change that leaves out what
 *  it was based on is refused whole: POST /state is the write that names no version. */
export function parseStateChanges(raw: unknown): { changes: StateChange[] } | { error: string } {
  const list = isRecord(raw) ? raw.changes : undefined;
  if (!Array.isArray(list) || list.length === 0) return { error: "changes array required" };
  if (list.length > MAX_STATE_CHANGES) return { error: `At most ${MAX_STATE_CHANGES} changes in one request` };
  const changes: StateChange[] = [];
  for (const [at, item] of list.entries()) {
    const change = parseChange(item, at);
    if (typeof change === "string") return { error: change };
    changes.push(change);
  }
  return { changes };
}

/**
 * Apply `changes` in order. A value may be replaced when it is the one the change was
 * based on, or what an earlier change of the same request left there (the caller made
 * both, the second on top of the first), or already what the change sets it to.
 */
export function mergeStateChanges(
  before: AppState, changes: readonly StateChange[], by: "agent" | "user", at: number, fits: (state: AppState) => boolean,
): StateChangesOutcome & { state: AppState } {
  // The one copy of the values, which may be tens of thousands, that the changes go into.
  const componentValues: Record<string, unknown> = { ...before.componentValues };
  let state: AppState = { ...before, componentValues };
  // Each key's version now, worked out once: a value can be megabytes.
  const versions = new Map<string, string | null>();
  const versionNow = (key: string): string | null => {
    if (!versions.has(key)) versions.set(key, versionAt(componentValues, key));
    return versions.get(key) ?? null;
  };
  const written = new Map<string, string>();
  const unsure = new Set<string>();
  /** The state with these values too, or null when it would not fit. */
  const withValues = (merged: AppState, values: Record<string, unknown>): AppState | null => {
    const replaced = Object.keys(values).map((key) => [key, Object.hasOwn(componentValues, key), componentValues[key]] as const);
    Object.assign(componentValues, values);
    const next = { ...merged, componentValues };
    if (fits(next)) return next;
    for (const [key, had, value] of replaced) if (had) componentValues[key] = value; else delete componentValues[key];
    return null;
  };
  const results = changes.map(({ actionId, values, base, reservedKey }): StateChangesOutcome["results"][number] => {
    if (reservedKey) {
      for (const key of Object.keys(values)) unsure.add(key);
      return { actionId, status: "reserved_key" };
    }
    const sent = Object.entries(values).map(([key, value]) => ({ key, version: versionOfValue(value) }));
    // The ledger, version and times come from the shared merge; the values are set beside it.
    const merged = mergeComponentValues({ ...state, componentValues: {} }, {}, by, at, actionId);
    let status: StateChangeStatus = "applied";
    if (merged.duplicate) status = "duplicate";
    else if (sent.some(({ key, version }) => ![base[key], written.get(key), version].includes(versionNow(key)))) status = "conflict";
    else {
      const next = withValues(merged.state, values);
      if (next) state = next; else status = "too_large";
    }
    if (status === "applied") for (const { key, version } of sent) versions.set(key, version);
    else for (const { key } of sent) unsure.add(key);
    if (merged.duplicate || status === "applied") for (const { key, version } of sent) written.set(key, version);
    return { actionId, status };
  });
  const keys = [...new Set(changes.flatMap((c) => Object.keys(c.values)))].filter((key) => !RESERVED_KEYS.has(key));
  const current = Object.fromEntries(keys.map((key) => {
    const version = versionNow(key);
    return [key, version !== null && unsure.has(key) ? { version, value: componentValues[key] } : { version }];
  }));
  return { state: results.some((r) => r.status === "applied") ? state : before, results, current };
}
