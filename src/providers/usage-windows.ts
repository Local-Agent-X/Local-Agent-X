/**
 * How much of a subscription's usage windows the owner has spent, as the
 * provider last reported it: Claude's five-hour and weekly limits, ChatGPT's
 * Codex limits. Each successful reply carries the numbers in its headers; the
 * latest per provider is kept in memory and served at GET /api/usage/limits,
 * which a theme's overlay draws from (a "usage left" gauge), and, for the plan
 * a chat runs on, with its context reading (plan-usage.ts).
 *
 * Which provider reports what (usage-windows.test.ts holds every provider to
 * this list):
 *   - Claude over HTTP (API key or subscription sign-in):
 *     anthropic-ratelimit-unified-<window>-utilization, 0..1, and
 *     -<window>-reset, Unix seconds. Only subscription traffic carries the
 *     unified headers; an API key's per-minute limits are not a usage window.
 *     Read off this install's own logged 429s: unified-5h and unified-7d.
 *   - Codex (ChatGPT sign-in): x-codex-primary-used-percent, 0..100, with
 *     -window-minutes and -reset-at, Unix seconds, and the same for secondary:
 *     the names the Codex CLI reads (openai/codex codex-rs/codex-api/src/
 *     rate_limits.rs, read 2027-01-01). Older replies counted the reset in
 *     -reset-after-seconds, which is still read when -reset-at is not there.
 *   - Grok (subscription sign-in): not in its replies; xai-usage.ts asks xAI.
 *   - The Claude CLI route never sees a response's headers, OpenAI-compatible
 *     endpoints (Grok, GPT API, local servers) send per-minute buckets, Gemini
 *     sends none, and Ollama runs on this machine: no usage window to report.
 *
 * In memory only: a number from before a restart may be hours stale, and the
 * next reply brings a fresh one. They are of one account: signing in or out
 * forgets them (forgetProviderUsage), and a reply to a request sent before that
 * is not recorded.
 */

export interface UsageWindow {
  /** "5h", "7d", or for Codex the window in minutes ("300m"). */
  id: string;
  /** "5-hour", "weekly", ... for a person reading it. */
  label: string;
  /** 0..1 of the window spent. */
  usedFraction: number;
  /** When it resets, epoch ms, when the provider said. */
  resetsAt?: number;
  /** How long it runs from one reset to the next, when that is known. */
  lengthMs?: number;
  /** It limits only the models with this in their name ("opus"). */
  ofModels?: string;
}

export type UsageProvider = "anthropic" | "codex" | "xai";

/** Asking for a provider's usage failed; cleared by the next answer. */
export interface UsageUnavailable {
  /** Failures since the last answer. */
  inARow: number;
  /** Epoch ms. */
  askAgainAt: number;
}

export interface ProviderUsage {
  provider: UsageProvider;
  windows: UsageWindow[];
  /** When these numbers arrived, epoch ms. */
  at: number;
  /** With no windows: the provider names the running one and says no use of it yet. */
  notYet?: Pick<UsageWindow, "label"> & { resetsAt: number };
  /** When the provider last answered without numbers, and these still held. */
  confirmedAt?: number;
}

/** Two ends of one period may be said this far apart. */
const SAME_RESET_MS = 60_000;

type HeaderSource = Headers | Record<string, string | undefined> | { get(name: string): string | null };

function header(headers: HeaderSource, name: string): string | undefined {
  if (typeof (headers as Headers).get === "function") return (headers as Headers).get(name) ?? undefined;
  const rec = headers as Record<string, string | undefined>;
  return rec[name] ?? rec[name.toLowerCase()];
}

function fraction(v: string | undefined, scale: number): number | null {
  if (v === undefined || v.trim() === "") return null;
  const n = Number(v) / scale;
  return Number.isFinite(n) && n >= 0 ? Math.min(1, n) : null;
}

const ANTHROPIC_WINDOWS: readonly Omit<UsageWindow, "usedFraction">[] = [
  { id: "5h", label: "5-hour", lengthMs: 5 * 3_600_000 },
  { id: "7d", label: "weekly", lengthMs: 7 * 86_400_000 },
  { id: "7d_opus", label: "weekly (Opus)", lengthMs: 7 * 86_400_000, ofModels: "opus" },
  { id: "7d_sonnet", label: "weekly (Sonnet)", lengthMs: 7 * 86_400_000, ofModels: "sonnet" },
];

/** Claude's subscription windows from one reply's headers; empty when it carried none. */
export function anthropicUsageWindows(headers: HeaderSource): UsageWindow[] {
  const out: UsageWindow[] = [];
  for (const w of ANTHROPIC_WINDOWS) {
    const used = fraction(header(headers, `anthropic-ratelimit-unified-${w.id}-utilization`), 1);
    if (used === null) continue;
    const reset = Number(header(headers, `anthropic-ratelimit-unified-${w.id}-reset`));
    out.push({ ...w, usedFraction: used, ...(reset > 0 ? { resetsAt: reset * 1000 } : {}) });
  }
  return out;
}

/** A length this near a whole number of weeks, days or hours is called that: a
 *  provider may say 299 minutes of its 5-hour window. */
const NEAR_MINUTES = 5;

function windowLabel(minutes: number): string {
  for (const [unit, one, many] of [[10_080, "weekly", "week"], [1_440, "daily", "day"], [60, "1-hour", "hour"]] as const) {
    const count = Math.round(minutes / unit);
    if (count > 0 && Math.abs(minutes - count * unit) <= NEAR_MINUTES) return count === 1 ? one : `${count}-${many}`;
  }
  return `${minutes}-minute`;
}

/** Codex's primary and secondary windows from one reply's headers; empty when it carried none. */
export function codexUsageWindows(headers: HeaderSource, now = Date.now()): UsageWindow[] {
  const out: UsageWindow[] = [];
  for (const slot of ["primary", "secondary"]) {
    const used = fraction(header(headers, `x-codex-${slot}-used-percent`), 100);
    if (used === null) continue;
    const minutes = Number(header(headers, `x-codex-${slot}-window-minutes`));
    const resetsAt = codexReset(headers, slot, now);
    // A plan without this window sends it empty: nothing used, of no length.
    if (used === 0 && !(minutes > 0) && resetsAt === undefined) continue;
    out.push({
      id: minutes > 0 ? `${minutes}m` : slot,
      label: minutes > 0 ? windowLabel(minutes) : slot,
      usedFraction: used,
      ...(minutes > 0 ? { lengthMs: minutes * 60_000 } : {}),
      ...(resetsAt === undefined ? {} : { resetsAt }),
    });
  }
  return out;
}

function codexReset(headers: HeaderSource, slot: string, now: number): number | undefined {
  const at = Number(header(headers, `x-codex-${slot}-reset-at`));
  if (at > 0) return at * 1000;
  const after = Number(header(headers, `x-codex-${slot}-reset-after-seconds`));
  return after > 0 ? now + after * 1000 : undefined;
}

const latest = new Map<UsageProvider, ProviderUsage>();
/** When each provider's account last changed, epoch ms. */
const accountSince = new Map<UsageProvider, number>();
const unavailable = new Map<UsageProvider, UsageUnavailable>();

/** Keep what one reply said about its provider's usage windows. `sentAt`: when
 *  its request went out; one from before the account changed is another's. */
export function recordProviderUsage(provider: "anthropic" | "codex", headers: HeaderSource, now = Date.now(), sentAt = now): void {
  const windows = provider === "anthropic" ? anthropicUsageWindows(headers) : codexUsageWindows(headers, now);
  if (windows.length > 0) recordUsageWindows(provider, windows, now, sentAt);
}

/** Keep these windows as the provider's latest. */
export function recordUsageWindows(provider: UsageProvider, windows: UsageWindow[], now: number, sentAt: number): void {
  if (isOfAnEarlierAccount(provider, sentAt)) return;
  latest.set(provider, { provider, windows, at: now });
  unavailable.delete(provider);
}

/** The provider answered, and has no use to report. Not the same as none: what
 *  it reported earlier in the same period stands, with its own time. */
export function recordNoUsageYet(provider: UsageProvider, notYet: NonNullable<ProviderUsage["notYet"]>, now: number, sentAt: number): void {
  if (isOfAnEarlierAccount(provider, sentAt)) return;
  const before = latest.get(provider);
  const holds = before?.windows.some((w) => w.label === notYet.label && Math.abs((w.resetsAt ?? 0) - notYet.resetsAt) <= SAME_RESET_MS);
  latest.set(provider, before && holds ? { ...before, confirmedAt: now } : { provider, windows: [], at: now, notYet });
  unavailable.delete(provider);
}

/** Asking the provider failed: what it said before is no longer shown as so. */
export function noteUsageUnavailable(provider: UsageProvider, failure: UsageUnavailable, sentAt: number): void {
  if (isOfAnEarlierAccount(provider, sentAt)) return;
  unavailable.set(provider, failure);
}

export function usageUnavailable(provider: UsageProvider): UsageUnavailable | undefined {
  return unavailable.get(provider);
}

function isOfAnEarlierAccount(provider: UsageProvider, sentAt: number): boolean {
  return sentAt <= (accountSince.get(provider) ?? -Infinity);
}

/** The account signed in to changed, or is gone: its numbers are nobody's now. */
export function forgetProviderUsage(provider: UsageProvider, now = Date.now()): void {
  latest.delete(provider);
  unavailable.delete(provider);
  accountSince.set(provider, now);
}

/** One provider's latest report. */
export function providerUsage(provider: UsageProvider): ProviderUsage | undefined {
  return unavailable.has(provider) ? undefined : latest.get(provider);
}

/** Every provider's latest numbers, newest first. */
export function latestProviderUsage(): ProviderUsage[] {
  return [...latest.values()].filter((p) => p.windows.length > 0 && !unavailable.has(p.provider)).sort((a, b) => b.at - a.at);
}

export function _resetProviderUsageForTests(): void {
  latest.clear();
  accountSince.clear();
  unavailable.clear();
}
