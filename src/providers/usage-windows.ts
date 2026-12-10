/**
 * How much of a subscription's usage windows the owner has spent, as the
 * provider last reported it: Claude's five-hour and weekly limits, ChatGPT's
 * Codex limits. Each successful reply carries the numbers in its headers; the
 * latest per provider is kept in memory and served at GET /api/usage/limits,
 * which a theme's overlay draws from (a "usage left" gauge).
 *
 * Which provider reports what (usage-windows.test.ts holds every provider to
 * this list):
 *   - Claude over HTTP (API key or subscription sign-in):
 *     anthropic-ratelimit-unified-<window>-utilization, 0..1, and
 *     -<window>-reset, Unix seconds. Only subscription traffic carries the
 *     unified headers; an API key's per-minute limits are not a usage window.
 *     Read off this install's own logged 429s: unified-5h and unified-7d.
 *   - Codex (ChatGPT sign-in): x-codex-primary-used-percent, 0..100, with
 *     -window-minutes and -reset-after-seconds, and the same for secondary,
 *     the header names the Codex CLI reads.
 *   - The Claude CLI route never sees a response's headers, OpenAI-compatible
 *     endpoints (Grok, GPT API, local servers) send per-minute buckets, Gemini
 *     sends none, and Ollama runs on this machine: no usage window to report.
 *
 * In memory only: a number from before a restart may be hours stale, and the
 * next reply brings a fresh one.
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
}

export type UsageProvider = "anthropic" | "codex";

export interface ProviderUsage {
  provider: UsageProvider;
  windows: UsageWindow[];
  /** When these numbers arrived, epoch ms. */
  at: number;
}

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

const ANTHROPIC_WINDOWS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "5h", label: "5-hour" },
  { id: "7d", label: "weekly" },
  { id: "7d_opus", label: "weekly (Opus)" },
  { id: "7d_sonnet", label: "weekly (Sonnet)" },
];

/** Claude's subscription windows from one reply's headers; empty when it carried none. */
export function anthropicUsageWindows(headers: HeaderSource): UsageWindow[] {
  const out: UsageWindow[] = [];
  for (const w of ANTHROPIC_WINDOWS) {
    const used = fraction(header(headers, `anthropic-ratelimit-unified-${w.id}-utilization`), 1);
    if (used === null) continue;
    const reset = Number(header(headers, `anthropic-ratelimit-unified-${w.id}-reset`));
    out.push({ id: w.id, label: w.label, usedFraction: used, ...(reset > 0 ? { resetsAt: reset * 1000 } : {}) });
  }
  return out;
}

function windowLabel(minutes: number): string {
  if (minutes % 10_080 === 0) return minutes === 10_080 ? "weekly" : `${minutes / 10_080}-week`;
  if (minutes % 1_440 === 0) return minutes === 1_440 ? "daily" : `${minutes / 1_440}-day`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour`;
  return `${minutes}-minute`;
}

/** Codex's primary and secondary windows from one reply's headers; empty when it carried none. */
export function codexUsageWindows(headers: HeaderSource, now = Date.now()): UsageWindow[] {
  const out: UsageWindow[] = [];
  for (const slot of ["primary", "secondary"]) {
    const used = fraction(header(headers, `x-codex-${slot}-used-percent`), 100);
    if (used === null) continue;
    const minutes = Number(header(headers, `x-codex-${slot}-window-minutes`));
    const after = Number(header(headers, `x-codex-${slot}-reset-after-seconds`));
    out.push({
      id: minutes > 0 ? `${minutes}m` : slot,
      label: minutes > 0 ? windowLabel(minutes) : slot,
      usedFraction: used,
      ...(after > 0 ? { resetsAt: now + after * 1000 } : {}),
    });
  }
  return out;
}

const latest = new Map<UsageProvider, ProviderUsage>();

/** Keep what one successful reply said about its provider's usage windows. */
export function recordProviderUsage(provider: UsageProvider, headers: HeaderSource, now = Date.now()): void {
  const windows = provider === "anthropic" ? anthropicUsageWindows(headers) : codexUsageWindows(headers, now);
  if (windows.length > 0) latest.set(provider, { provider, windows, at: now });
}

/** Every provider's latest report, newest first. */
export function latestProviderUsage(): ProviderUsage[] {
  return [...latest.values()].sort((a, b) => b.at - a.at);
}

export function _resetProviderUsageForTests(): void {
  latest.clear();
}
