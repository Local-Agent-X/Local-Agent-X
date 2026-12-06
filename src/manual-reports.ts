import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "./lax-data-dir.js";
import { atomicWriteFileSync } from "./util/json-store.js";
import { PROVIDERS } from "./providers/registry.js";
import { PROVIDER_IDS } from "./providers/provider-ids.js";
import { TOOL_POLICIES } from "./tool-policy/tool-policies.js";
import { isBlockLayer } from "./types.js";
import { canonicalFetch } from "./tools/web-egress.js";
import { isLocalOnlyMode } from "./local-only-policy.js";
import { readOp } from "./ops/op-store.js";

const CAP = 30;
const DRAFT_TTL_MS = 10 * 60_000;
const preferencePath = () => join(getLaxDir(), "manual-reports.json");
// Read on first use: the audit phase imports this module, and the provider
// registry is still loading at that point on some import orders.
let known: { models: Set<string>; tools: Set<string> } | null = null;
const knownNames = () => known ??= {
  models: new Set(PROVIDER_IDS.flatMap((id) => PROVIDERS[id].models)),
  tools: new Set(Object.keys(TOOL_POLICIES).filter((name) => !name.includes("*"))),
};
const appVersion = (() => {
  try {
    const version = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")).version;
    if (typeof version === "string" && /^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(version)) return version;
  } catch { /* packaged source may be unavailable */ }
  return "unknown";
})();

interface ReportEvent {
  component: "tool" | "desktop";
  outcome: "blocked" | "failed" | "unclean-exit";
  model: string | null;
  tool?: string;
  gate?: string;
  /** An unclean exit's day (UTC), never its time or its report's contents. */
  day?: string;
}

const events = new Map<string, ReportEvent>();
const drafts = new Map<string, { body: string; destination: string; expires: number; eventId: string }>();

function appendBounded<T>(map: Map<string, T>, value: T): string {
  const id = randomUUID();
  map.set(id, value);
  if (map.size > CAP) map.delete(map.keys().next().value!);
  return id;
}

export function manualReportsEnabled(): boolean {
  try { return JSON.parse(readFileSync(preferencePath(), "utf8")).enabled === true; }
  catch { return false; }
}

export function setManualReportsEnabled(enabled: boolean): void {
  mkdirSync(getLaxDir(), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(preferencePath(), JSON.stringify({ enabled }), { mode: 0o600 });
  if (!enabled) { events.clear(); drafts.clear(); }
}

export function recordManualReportFailure(status: unknown, tool: string, layer: unknown, modelId?: string, operationId?: string): void {
  if ((status !== "blocked" && status !== "error" && status !== "timeout") || !manualReportsEnabled()) return;
  let model = modelId;
  if (!model && operationId) {
    try { model = readOp(operationId)?.model; }
    catch { /* an unavailable operation has no reportable model */ }
  }
  appendBounded(events, {
    component: "tool",
    outcome: status === "blocked" ? "blocked" : "failed",
    model: typeof model === "string" && knownNames().models.has(model) ? model : null,
    tool: knownNames().tools.has(tool) ? tool : "other",
    ...(status === "blocked" ? { gate: isBlockLayer(layer) ? layer : "unknown" } : {}),
  });
}

function reportDestination(): string | null {
  if (isLocalOnlyMode()) return null;
  try {
    const url = new URL(process.env.LAX_MANUAL_REPORT_URL ?? "");
    if (url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash) return url.href;
  } catch { /* a collector must be configured by the deployment */ }
  return null;
}

/** How long an unclean exit stays reportable. A crash report is kept on disk
 *  for the owner; it used to stand as one undated event for as long as any
 *  such file existed, and could be sent again and again. */
const CRASH_WINDOW_MS = 14 * 24 * 60 * 60_000;
const CRASH_FILE = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-\d{3}Z\.md$/;
const CRASH_ID = "desktop-crash:";
/** Crashes sent from this run of the app. */
const sentCrashes = new Set<string>();

/** One event per recent crash report, named by its file and carrying only its day. */
function desktopCrashes(now = Date.now()): Array<[string, ReportEvent]> {
  let files: string[];
  try { files = readdirSync(join(getLaxDir(), "crash-reports")); }
  catch { return []; /* a clean install has no crash reports directory */ }
  return files.flatMap((name): Array<[string, ReportEvent]> => {
    const m = CRASH_FILE.exec(name);
    const at = m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`) : NaN;
    if (!m || !(now - at <= CRASH_WINDOW_MS) || sentCrashes.has(name)) return [];
    return [[CRASH_ID + name, { component: "desktop", outcome: "unclean-exit", model: null, day: m[1] }]];
  });
}

function eventById(eventId: string): ReportEvent | undefined {
  if (!eventId.startsWith(CRASH_ID)) return events.get(eventId);
  return desktopCrashes().find(([id]) => id === eventId)?.[1];
}

export function manualReportOptions() {
  const enabled = manualReportsEnabled();
  const recent = enabled ? [...events].reverse().map(([id, event]) => ({ id, ...event })) : [];
  if (enabled) for (const [id, crash] of desktopCrashes()) recent.push({ id, ...crash });
  return { enabled, destination: reportDestination(), recent };
}

export function previewManualReport(eventId: string, falseAlarm: boolean) {
  if (!manualReportsEnabled()) return null;
  const event = eventById(eventId);
  if (!event || (falseAlarm && event.outcome !== "blocked")) return null;
  const body = JSON.stringify({
    schemaVersion: 1,
    appVersion,
    os: process.platform,
    ...event,
    ...(event.outcome === "blocked" ? { possibleFalseAlarm: falseAlarm } : {}),
  }, null, 2);
  const destination = reportDestination();
  const draftId = destination ? appendBounded(drafts, { body, destination, expires: Date.now() + DRAFT_TTL_MS, eventId }) : null;
  return { body, destination, draftId };
}

export async function sendManualReport(draftId: string): Promise<"sent" | "invalid" | "failed"> {
  const draft = drafts.get(draftId);
  if (!draft || !manualReportsEnabled() || draft.expires <= Date.now() || draft.destination !== reportDestination()) return "invalid";
  drafts.delete(draftId);
  try {
    const response = await canonicalFetch(draft.destination, {
      method: "POST", body: draft.body, headers: { "Content-Type": "application/json" }, maxRedirects: 0,
    });
    await response.body?.cancel();
    if (response.ok && draft.eventId.startsWith(CRASH_ID)) sentCrashes.add(draft.eventId.slice(CRASH_ID.length));
    return response.ok ? "sent" : "failed";
  } catch { return "failed"; }
}
