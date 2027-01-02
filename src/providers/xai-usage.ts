/**
 * How much of a Grok subscription is used, asked of xAI: Grok's replies carry
 * no usage window, so unlike Claude's and ChatGPT's (usage-windows.ts) it takes
 * a request of its own. The one provider where the owner allowed that
 * (2027-01-01).
 *
 * The endpoint is the one xAI's own open-source CLI reads, and is undocumented:
 * it may change or go away. So it is best effort. Any failure, refusal or
 * answer of another shape leaves the plan usage "not reported right now", never
 * an error, and nothing waits for it.
 *
 * Only for the subscription sign-in (auth/xai.ts), never with an API key. The
 * token comes from that sign-in's own getter, so its renewal keeps one owner
 * and a process that borrows the sign-in does not renew it, and it goes to the
 * one address below and nowhere else: a redirect is refused. Of the answer the
 * percent and the period are read; the amounts of money in it are not.
 *
 *   { config: { creditUsagePercent: 0..100 used,
 *               currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY" | …, start, end } } }
 * with every field optional. The percent is left out until some use registers,
 * while the period is there: nothing to report yet, which is neither a failure
 * nor known to be 0%.
 */
import { getXaiApiKey, loadXaiTokens } from "../auth/xai.js";
import { isLocalOnlyMode } from "../local-only-policy.js";
import { createLogger } from "../logger.js";
import { noteUsageUnavailable, providerUsage, recordNoUsageYet, recordUsageWindows, usageUnavailable, type ProviderUsage, type UsageWindow } from "./usage-windows.js";

const logger = createLogger("providers.xai-usage");

const XAI_USAGE_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const TIMEOUT_MS = 8_000;
/** Opening the numbers asks again only when they are older than this. */
const FRESH_MS = 3 * 60_000;
/** After a failure, doubling with each one in a row. */
const BACK_OFF_MS = 5 * 60_000;
const MAX_BACK_OFF_MS = 60 * 60_000;

const PERIODS: Record<string, { id: string; label: string; lengthMs?: number }> = {
  USAGE_PERIOD_TYPE_WEEKLY: { id: "7d", label: "weekly", lengthMs: 7 * 86_400_000 },
  USAGE_PERIOD_TYPE_MONTHLY: { id: "month", label: "monthly" },
};
const SOME_PERIOD = { id: "period", label: "usage" };

/** The window in xAI's answer, or null when it does not say how much is used. */
export function xaiUsageWindow(body: unknown): UsageWindow | null {
  const config = fieldsOf(fieldsOf(body).config);
  const used = config.creditUsagePercent;
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0) return null;
  const period = fieldsOf(config.currentPeriod);
  const of = periodOf(period.type);
  const end = timeOf(period.end);
  const length = end - timeOf(period.start);
  return { ...of, usedFraction: Math.min(1, used / 100), ...(end > 0 ? { resetsAt: end } : {}), ...(length > 0 ? { lengthMs: length } : {}) };
}

/** The running period of an answer that leaves the percent out; null when it
 *  has one, good or bad, or no period that is still running. */
export function xaiNoUsageYet(body: unknown, now: number): NonNullable<ProviderUsage["notYet"]> | null {
  const config = fieldsOf(fieldsOf(body).config);
  const period = fieldsOf(config.currentPeriod);
  const resetsAt = timeOf(period.end);
  return config.creditUsagePercent === undefined && resetsAt > now ? { label: periodOf(period.type).label, resetsAt } : null;
}

function periodOf(type: unknown): (typeof PERIODS)[string] {
  return typeof type === "string" && Object.hasOwn(PERIODS, type) ? PERIODS[type] : SOME_PERIOD;
}

function timeOf(value: unknown): number {
  return typeof value === "string" ? Date.parse(value) : NaN;
}

function fieldsOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

let inFlight: Promise<void> | null = null;

export function isXaiUsageAsked(): boolean {
  return inFlight !== null;
}

/** Ask xAI, unless it is being asked, failed lately, or cannot be: an API key,
 *  or local-only mode. `ifOld`: also not when the numbers are recent. Never
 *  throws; nobody needs to wait for it. */
export function refreshXaiUsage(opts: { ifOld: boolean }): Promise<void> {
  if (inFlight) return inFlight;
  const now = Date.now();
  if (isLocalOnlyMode() || !loadXaiTokens()) return Promise.resolve();
  if ((usageUnavailable("xai")?.askAgainAt ?? 0) > now) return Promise.resolve();
  const known = providerUsage("xai");
  if (opts.ifOld && now - (known?.confirmedAt ?? known?.at ?? -Infinity) < FRESH_MS) return Promise.resolve();
  inFlight = askXai(now).finally(() => { inFlight = null; });
  return inFlight;
}

async function askXai(sentAt: number): Promise<void> {
  const failed = await readInto(sentAt).catch((e: unknown) => (e as Error).name);
  if (!failed) return;
  // Only what kind of failure: nothing of the request or the answer is logged.
  logger.info(`[xai-usage] no usage from xAI: ${failed}`);
  const inARow = (usageUnavailable("xai")?.inARow ?? 0) + 1;
  noteUsageUnavailable("xai", { inARow, askAgainAt: Date.now() + Math.min(MAX_BACK_OFF_MS, BACK_OFF_MS * 2 ** (inARow - 1)) }, sentAt);
}

/** Records the answer; else why there is none. */
async function readInto(sentAt: number): Promise<string | null> {
  const token = await getXaiApiKey();
  if (!token) return "no usable sign-in";
  const res = await fetch(XAI_USAGE_URL, {
    headers: { Authorization: `Bearer ${token}`, "X-XAI-Token-Auth": "xai-grok-cli", Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    await res.body?.cancel();
    return `HTTP ${res.status}`;
  }
  const body: unknown = await res.json();
  const now = Date.now();
  const window = xaiUsageWindow(body);
  const notYet = xaiNoUsageYet(body, now);
  if (window) recordUsageWindows("xai", [window], now, sentAt);
  else if (notYet) recordNoUsageYet("xai", notYet, now, sentAt);
  else return "an answer without a usable percent";
  return null;
}
