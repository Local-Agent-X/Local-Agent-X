/**
 * Hook Config — reads ~/.lax/hooks.json and checks every hook against the
 * declared event table (HOOK_EVENTS in hook-types.ts) instead of casting it.
 *
 * The check never drops a hook the engine would have run. A hook is dropped,
 * with a logged reason, only when it could never have run: an event the engine
 * never fires, a type other than command or http, a missing or empty command
 * (or url), a timeout the runtime refused to start with, or a tool filter that
 * can never match. Everything else loads, read the way the engine has always
 * read it: a null optional field is absent, an unknown field is warned about
 * and ignored, and a field of an odd shape is warned about and read as before.
 * A config the file cannot express (not JSON, no `hooks` array) loads no
 * hooks, as it always has.
 */

import { existsSync, readFileSync } from "node:fs";
import { HOOK_EVENTS, isHookEvent, type HookDefinition, type HookEvent } from "./hook-types.js";
import { createLogger } from "../logger.js";

const logger = createLogger("hooks.hook-config");

const HOOK_TYPES = ["command", "http"] as const;
type HookType = (typeof HOOK_TYPES)[number];
const TARGET_BY_TYPE: Record<HookType, "command" | "url"> = { command: "command", http: "url" };
const TOP_LEVEL_FIELDS = new Set(["hooks"]);

/** What reading one field decided: keep `value` (with a warning when it was
 *  read from an odd shape), leave the field out with a warning, or drop the
 *  whole hook because the engine could never have run it. */
type FieldVerdict = { value: unknown; note?: string } | { ignore: string } | { drop: string };
type FieldReader = (value: unknown, entry: Record<string, unknown>) => FieldVerdict;

const show = (v: unknown): string => JSON.stringify(v) ?? String(v);

/** The type's own target field: required (non-empty) for that type, unused by
 *  the other. The engine skips a hook whose target is missing or empty. */
const targetOf = (type: HookType): FieldReader => (v, entry) => {
  if (entry.type !== type) return typeof v === "string" ? { value: v } : { ignore: `is not used by ${String(entry.type)} hooks` };
  return typeof v === "string" && v !== "" ? { value: v } : { drop: `${type} hooks need "${TARGET_BY_TYPE[type]}" (a non-empty string)` };
};

/** Every field a hook may carry and how the engine reads it. `event` and
 *  `type` are read first: without both, nothing else about the hook matters. */
const HOOK_FIELDS: Record<keyof HookDefinition, FieldReader> = {
  event: (v) => (typeof v === "string" && isHookEvent(v) ? { value: v } : { drop: `event is not a hook event (${show(v)}), so it would never fire` }),
  type: (v) => ((HOOK_TYPES as readonly unknown[]).includes(v) ? { value: v } : { drop: `type must be one of ${HOOK_TYPES.join(", ")} (got ${show(v)})` }),
  command: targetOf("command"),
  url: targetOf("http"),
  name: (v) => (typeof v === "string" ? { value: v } : { ignore: "is not a string; the hook is logged by its type and event" }),
  toolFilter: (v, entry) => {
    if (typeof v === "string") return { value: v };
    // The engine applies a filter only when it is truthy and the event names a
    // tool; a filter that is not a string then matches no tool at all.
    if (!v) return { ignore: "is not a tool name; the hook fires for every tool, as it always has" };
    const namesTool = (HOOK_EVENTS[entry.event as HookEvent].payload.http as readonly string[]).includes("toolName");
    return namesTool ? { drop: `toolFilter ${show(v)} is not a tool name, so the hook could never fire` } : { ignore: `is not used by ${String(entry.event)}` };
  },
  timeout: (v) => {
    // Read as the engine always has (`timeout * 1000`); a negative or
    // non-numeric value made the runtime refuse to start the hook.
    const seconds = typeof v === "number" ? v : Number(v);
    if (!Number.isFinite(seconds) || seconds < 0) return { drop: `timeout must be a number of seconds, 0 or more (got ${show(v)}); the hook could never start` };
    return typeof v === "number" ? { value: v } : { value: seconds, note: `is not a number; read as ${seconds} seconds` };
  },
  async: (v) => (typeof v === "boolean" ? { value: v } : { value: Boolean(v), note: `is not true or false; read as ${Boolean(v)}` }),
};

/** One note about hooks.json. `index` is the entry's position in `hooks`
 *  (-1 for the file as a whole). */
export interface HookConfigIssue {
  index: number;
  reason: string;
}

/** Read one entry: the hook it loads as, or why it was dropped, and what was
 *  warned about along the way. */
function readHook(entry: unknown): { hook?: HookDefinition; drop?: string; warnings: string[] } {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { drop: "is not an object", warnings: [] };
  const raw = entry as Record<string, unknown>;
  const hook: Record<string, unknown> = {};
  const warnings: string[] = [];
  const target = TARGET_BY_TYPE[raw.type as HookType] as string | undefined;
  const mustHave = new Set(["event", "type", ...(target ? [target] : [])]);
  for (const key of new Set([...mustHave, ...Object.keys(raw)])) {
    if (!Object.prototype.hasOwnProperty.call(HOOK_FIELDS, key)) { warnings.push(`unknown field "${key}" ignored`); continue; }
    const value = raw[key] === null ? undefined : raw[key];
    if (value === undefined && !mustHave.has(key)) continue;
    const verdict = HOOK_FIELDS[key as keyof HookDefinition](value, raw);
    if ("drop" in verdict) return { drop: verdict.drop, warnings };
    if ("ignore" in verdict) { warnings.push(`${key} ${verdict.ignore}; ignored`); continue; }
    if (verdict.note) warnings.push(`${key} ${verdict.note}`);
    hook[key] = verdict.value;
  }
  return { hook: hook as unknown as HookDefinition, warnings };
}

/** Check a parsed hooks.json. Returns the hooks that load, the entries dropped
 *  (each could never have run), and the warnings about hooks that load anyway
 *  (an unknown top-level key is one: it is ignored). */
export function parseHooksConfig(config: unknown): { hooks: HookDefinition[]; dropped: HookConfigIssue[]; warnings: HookConfigIssue[] } {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return { hooks: [], dropped: [{ index: -1, reason: "hooks.json is not a JSON object" }], warnings: [] };
  }
  const top = config as Record<string, unknown>;
  const warnings: HookConfigIssue[] = Object.keys(top)
    .filter((key) => !TOP_LEVEL_FIELDS.has(key))
    .map((key) => ({ index: -1, reason: `unknown top-level field "${key}" ignored` }));
  if (!Array.isArray(top.hooks)) {
    return { hooks: [], dropped: [{ index: -1, reason: `"hooks" is not an array` }], warnings };
  }
  const hooks: HookDefinition[] = [];
  const dropped: HookConfigIssue[] = [];
  top.hooks.forEach((entry: unknown, index) => {
    const read = readHook(entry);
    const at = `hook ${index}${entryLabel(entry)}`;
    for (const w of read.warnings) warnings.push({ index, reason: `${at}: ${w}` });
    if (read.hook) hooks.push(read.hook);
    else dropped.push({ index, reason: `${at} dropped: ${read.drop}` });
  });
  return { hooks, dropped, warnings };
}

function entryLabel(entry: unknown): string {
  const name = entry && typeof entry === "object" ? (entry as { name?: unknown }).name : undefined;
  return typeof name === "string" && name ? ` ("${name}")` : "";
}

/** Read and check the hooks file at `path`; every drop and warning is logged. */
export function loadHooksConfig(path: string): HookDefinition[] {
  try {
    if (!existsSync(path)) return [];
    const { hooks, dropped, warnings } = parseHooksConfig(JSON.parse(readFileSync(path, "utf-8")));
    for (const issue of [...dropped, ...warnings]) logger.warn(`[hooks] ${path}: ${issue.reason}`);
    logger.info(`[hooks] Loaded ${hooks.length} hooks from ${path}`);
    return hooks;
  } catch (e) {
    logger.warn(`[hooks] Failed to load hooks: ${(e as Error).message}`);
    return [];
  }
}
