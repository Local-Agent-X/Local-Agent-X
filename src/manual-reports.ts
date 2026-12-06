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
const knownModels = new Set(PROVIDER_IDS.flatMap((id) => PROVIDERS[id].models));
const knownTools = new Set(Object.keys(TOOL_POLICIES).filter((name) => !name.includes("*")));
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
}

const events = new Map<string, ReportEvent>();
const drafts = new Map<string, { body: string; destination: string; expires: number }>();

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
    model: typeof model === "string" && knownModels.has(model) ? model : null,
    tool: knownTools.has(tool) ? tool : "other",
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

function desktopCrash(): ReportEvent | null {
  try {
    const files = readdirSync(join(getLaxDir(), "crash-reports"));
    if (files.some((name) => /^\d{4}-\d{2}-\d{2}T[\d-]+Z\.md$/.test(name))) {
      return { component: "desktop", outcome: "unclean-exit", model: null };
    }
  } catch { /* a clean install has no crash reports directory */ }
  return null;
}

export function manualReportOptions() {
  const enabled = manualReportsEnabled();
  const crash = enabled ? desktopCrash() : null;
  const recent = enabled ? [...events].reverse().map(([id, event]) => ({ id, ...event })) : [];
  if (crash) recent.push({ id: "desktop-crash", ...crash });
  return { enabled, destination: reportDestination(), recent };
}

export function previewManualReport(eventId: string, falseAlarm: boolean) {
  if (!manualReportsEnabled()) return null;
  const event = eventId === "desktop-crash" ? desktopCrash() : events.get(eventId);
  if (!event || (falseAlarm && event.outcome !== "blocked")) return null;
  const body = JSON.stringify({
    schemaVersion: 1,
    appVersion,
    os: process.platform,
    ...event,
    ...(event.outcome === "blocked" ? { possibleFalseAlarm: falseAlarm } : {}),
  }, null, 2);
  const destination = reportDestination();
  const draftId = destination ? appendBounded(drafts, { body, destination, expires: Date.now() + DRAFT_TTL_MS }) : null;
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
    return response.ok ? "sent" : "failed";
  } catch { return "failed"; }
}
