/**
 * "Spent while you were away": what the app spent on its own in the window,
 * with no message of the owner's behind it. One install's day came to $86.68
 * at API prices, of which a chat waking to report ended work, figure checks,
 * build workers and cache keep-alives were a third, and none of it showed as
 * such (2026-12-19).
 *
 * Read from the same runs as the rest of the Usage tab (runs.ts) plus the cost
 * ledger's keep-alive records, which are stamped from 2026-12-19 on; earlier
 * keep-alives are not told apart from other calls and are not counted here.
 */
import type { RunSummary } from "./runs.js";
import { OP_TYPE } from "../ops/op-types.js";
import { getKeepAliveUsageSince } from "../cost-tracker.js";

export type AwayKind = "wake-up" | "figures check" | "build worker" | "background job" | "cache keep-alive" | "asked by another Agent X or app";

export interface AwayLine {
  kind: AwayKind;
  /** What the line covers, in words for the screen. */
  what: string;
  runs: number;
  promptTokens: number;
  apiPriceUsd: number;
}

export interface AwaySpend {
  lines: AwayLine[];
  total: { runs: number; promptTokens: number; apiPriceUsd: number };
}

const WHAT: Record<AwayKind, string> = {
  "wake-up": "A chat woken by the app: background work ended, a build decision, a reminder",
  "figures check": "Checking a reply's numbers against what its run printed",
  "build worker": "Builders, reviewers and fix rounds a build started",
  "background job": "Scheduled and other background jobs",
  "cache keep-alive": "Keeping a chat's prompt cache warm while it sat idle",
  "asked by another Agent X or app": "Turns another Agent X or an app on this computer started",
};

/** Which away line a run belongs on; null for a turn the owner typed. */
export function awayKindOf(run: Pick<RunSummary, "kind" | "reason">): AwayKind | null {
  if (run.kind === "chat") {
    if (run.reason === "another Agent X or app asked") return "asked by another Agent X or app";
    return /you typed$/.test(run.reason) ? null : "wake-up";
  }
  if (run.kind === "worker") return "build worker";
  return run.reason === OP_TYPE.verifyDeliverable.replace(/_/g, " ") ? "figures check" : "background job";
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

export function awaySpend(runs: readonly RunSummary[], sinceMs: number): AwaySpend {
  const lines = new Map<AwayKind, AwayLine>();
  const add = (kind: AwayKind, count: number, tokens: number, usd: number) => {
    const line = lines.get(kind) ?? { kind, what: WHAT[kind], runs: 0, promptTokens: 0, apiPriceUsd: 0 };
    line.runs += count;
    line.promptTokens += tokens;
    line.apiPriceUsd = round2(line.apiPriceUsd + usd);
    lines.set(kind, line);
  };
  for (const run of runs) {
    const kind = awayKindOf(run);
    if (kind) add(kind, 1, run.promptTokens, run.apiPriceUsd);
  }
  const keepAlives = getKeepAliveUsageSince(sinceMs);
  if (keepAlives.calls > 0) add("cache keep-alive", keepAlives.calls, keepAlives.cacheReadTokens, keepAlives.costUsd);
  const sorted = [...lines.values()].sort((a, b) => b.apiPriceUsd - a.apiPriceUsd || b.promptTokens - a.promptTokens);
  return {
    lines: sorted,
    total: {
      runs: sorted.reduce((n, l) => n + l.runs, 0),
      promptTokens: sorted.reduce((n, l) => n + l.promptTokens, 0),
      apiPriceUsd: round2(sorted.reduce((n, l) => n + l.apiPriceUsd, 0)),
    },
  };
}
