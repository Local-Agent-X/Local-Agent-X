import type { RouteHandler } from "../../server-context.js";
import { jsonResponse, safeParseBody } from "../../server-utils.js";
import { getToolStats, getToolSuccessRate, getRecentFailures } from "../../tool-tracker.js";
import { getCrashReport, getTopCrashPatterns } from "../../crash-analytics.js";
import { runStartupTests } from "../../startup-test.js";

export const handleDiagnosticsRoutes: RouteHandler = async (method, url, req, res, ctx, _role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  if (url.pathname === "/api/manual-reports" || url.pathname.startsWith("/api/manual-reports/")) {
    return handleManualReports(method, url, req, res, ctx, _role);
  }

  // Tool stats
  if (method === "GET" && url.pathname === "/api/tools/stats") {
    json(200, { stats: getToolStats(), successRate: getToolSuccessRate(), recentFailures: getRecentFailures(20) }); return true;
  }

  // Top failing tools — ranked by failure rate over recent calls
  if (method === "GET" && url.pathname === "/api/tools/top-failures") {
    const stats = getToolStats();
    const limit = parseInt(url.searchParams.get("limit") || "10", 10);
    const ranked = Object.entries(stats)
      .filter(([, s]) => (s.totalCalls || 0) >= 3) // ignore noise
      .map(([name, s]) => ({
        name,
        totalCalls: s.totalCalls || 0,
        failures: s.failures || 0,
        failureRate: s.totalCalls ? (s.failures || 0) / s.totalCalls : 0,
        avgDurationMs: Math.round(s.avgDurationMs || 0),
        lastFailure: s.lastFailure,
        lastFailureTime: s.lastFailureTime,
      }))
      .filter((t) => t.failures > 0)
      .sort((a, b) => b.failureRate - a.failureRate || b.failures - a.failures)
      .slice(0, limit);
    json(200, { tools: ranked, recent: getRecentFailures(20) }); return true;
  }

  // Circuit breaker snapshot — which (session, tool) breakers are tripped
  if (method === "GET" && url.pathname === "/api/circuit-breakers") {
    const { getCircuitSnapshot } = await import("../../circuit-breaker.js");
    json(200, { breakers: getCircuitSnapshot() }); return true;
  }

  // Correction history — patterns the user has flagged
  if (method === "GET" && url.pathname === "/api/corrections") {
    try {
      const { CorrectionLearner } = await import("../../cognition/correction-learning.js");
      const learner = CorrectionLearner.getInstance();
      const limit = parseInt(url.searchParams.get("limit") || "50", 10);
      const history = learner.getCorrectionHistory().slice(-limit);
      json(200, {
        recent: history,
        patterns: learner.getFrequentMistakes(),
      });
    } catch (e) {
      json(500, { error: (e as Error).message });
    }
    return true;
  }

  // Worker sessions (IDE worker pattern)
  if (method === "GET" && url.pathname === "/api/workers") {
    const { listWorkerSessions } = await import("../../worker-session.js");
    json(200, { workers: listWorkerSessions() }); return true;
  }

  // Crashes
  if (method === "GET" && url.pathname === "/api/crashes") {
    json(200, { report: getCrashReport(), topPatterns: getTopCrashPatterns(10) }); return true;
  }

  // Startup tests
  if (method === "GET" && url.pathname === "/api/startup-tests") {
    json(200, { results: await runStartupTests() }); return true;
  }

  if (await handleUsageRoutes(method, url, json)) return true;

  // Doctor / self-diagnostics API
  if (method === "GET" && url.pathname === "/api/doctor") {
    try {
      const { runDoctor } = await import("../../doctor.js");
      const report = await runDoctor();
      json(200, report);
    } catch (e) { json(500, { error: (e as Error).message }); }
    return true;
  }

  return false;
};

const handleManualReports: RouteHandler = async (method, url, req, res, ctx, role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  if (role !== "operator") { json(403, { error: "Only the owner can manage reports." }); return true; }
  const reports = await import("../../manual-reports.js");
  if (method === "GET" && url.pathname === "/api/manual-reports") {
    json(200, reports.manualReportOptions()); return true;
  }
  if (method !== "POST") return false;
  const body = await safeParseBody(req);
  if (!body || Array.isArray(body)) { json(400, { error: "Invalid report request." }); return true; }
  if (url.pathname === "/api/manual-reports" && typeof body.enabled === "boolean") {
    reports.setManualReportsEnabled(body.enabled);
    ctx.broadcastAll({ type: "settings_changed", settings: { manualReports: true } });
    json(200, reports.manualReportOptions()); return true;
  }
  if (url.pathname === "/api/manual-reports/preview" && typeof body.eventId === "string") {
    const preview = reports.previewManualReport(body.eventId, body.possibleFalseAlarm === true);
    if (preview) json(200, preview);
    else json(409, { error: "Enable manual reports and select an available event." });
    return true;
  }
  if (url.pathname === "/api/manual-reports/send" && typeof body.draftId === "string") {
    const result = await reports.sendManualReport(body.draftId);
    if (result === "sent") {
      ctx.broadcastAll({ type: "settings_changed", settings: { manualReports: true } });
      json(200, { sent: true });
    } else if (result === "invalid") json(409, { error: "This preview expired or reporting was turned off. Preview the report again." });
    else json(502, { error: "The server did not confirm receipt. Preview again to retry." });
    return true;
  }
  json(400, { error: "Invalid report request." }); return true;
};

/** Usage reports: the cost report, the runs that cost most, and the
 *  subscription's usage windows. GETs only; nothing changes. */
async function handleUsageRoutes(method: string, url: URL, json: (status: number, data: unknown) => void): Promise<boolean> {
  // Usage/cost report API
  if (method === "GET" && url.pathname === "/api/usage") {
    try {
      const { getUsageSummary, getBillableCostSince, getModelBreakdown, getResolvedAuthSource } = await import("../../cost-tracker.js");
      const { getRuntimeConfig } = await import("../../config.js");
      const period = url.searchParams.get("period") || "today";
      let since: number | undefined;
      if (period === "today") { const d = new Date(); d.setHours(0, 0, 0, 0); since = d.getTime(); }
      else if (period === "week") since = Date.now() - 7 * 86400000;
      else if (period === "month") since = Date.now() - 30 * 86400000;

      const summary = getUsageSummary({ since });
      const billable = getBillableCostSince(since);
      const authSource = getResolvedAuthSource();
      const cfg = getRuntimeConfig();
      json(200, {
        period,
        totalUsd: summary.totalCostUsd,
        billableUsd: billable.costUsd,   // real per-call API spend
        shadowUsd: billable.shadowUsd,   // subscription/local — estimated, not real money
        inputTokens: summary.totalInputTokens,
        outputTokens: summary.totalOutputTokens,
        // Per model: tokens, cost, provider, and whether it's real-money (API key).
        // Local models report token counts too (cost $0 — free).
        byModel: getModelBreakdown(since),
        // Subscription = flat-rate (estimate). local = free. api-key = real per-call.
        authMode: authSource === "oauth" ? "subscription"
          : authSource === "sentinel" ? "local"
          : authSource ? "api-key" : "unknown",
        budgets: {
          dailyBudgetUsd: cfg.dailyBudgetUsd ?? 0,
          sessionBudgetUsd: cfg.sessionBudgetUsd ?? 0,
          modelDailyBudgetsUsd: cfg.modelDailyBudgetsUsd ?? {},
        },
      });
    } catch (e) { json(500, { error: (e as Error).message }); }
    return true;
  }
  if (await handleUsageRunsRoutes(method, url, json)) return true;
  return handleUsageLimitsRoute(method, url, json);
}

/** How much of each subscription's usage windows is spent, as its provider
 *  last reported it (providers/usage-windows.ts); a theme's overlay reads it. */
async function handleUsageLimitsRoute(method: string, url: URL, json: (status: number, data: unknown) => void): Promise<boolean> {
  if (method !== "GET" || url.pathname !== "/api/usage/limits") return false;
  const { latestProviderUsage } = await import("../../providers/usage-windows.js");
  json(200, { providers: latestProviderUsage() });
  return true;
}

/** Where the tokens went: the most expensive recent runs and what drove each
 *  (usage-report/). GETs that read op records; nothing changes. */
async function handleUsageRunsRoutes(method: string, url: URL, json: (status: number, data: unknown) => void): Promise<boolean> {
  if (method === "GET" && url.pathname === "/api/usage/runs") {
    try {
      const { usageReport } = await import("../../usage-report/runs.js");
      const hours = Math.min(Math.max(Number(url.searchParams.get("hours")) || 24, 1), 24 * 30);
      json(200, usageReport(hours));
    } catch (e) { json(500, { error: (e as Error).message }); }
    return true;
  }
  const runMatch = method === "GET" ? url.pathname.match(/^\/api\/usage\/runs\/(op_[A-Za-z0-9_]{1,80})$/) : null;
  if (runMatch) {
    try {
      const { runDetail } = await import("../../usage-report/runs.js");
      const detail = runDetail(runMatch[1]);
      if (detail) json(200, detail); else json(404, { error: "No such run" });
    } catch (e) { json(500, { error: (e as Error).message }); }
    return true;
  }
  return false;
}
