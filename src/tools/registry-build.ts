import type { ToolDefinition } from "../types.js";
import { createToolSearchTool } from "./tool-search.js";
import { type UnifiedToolRegistry, unifiedRegistry } from "./registry.js";
import { applyPrompts, buildToolPromptSection } from "./tool-prompt-builder.js";
import { applyAudiences } from "./audience-map.js";
import { readTool, writeTool, editTool, editLinesTool, multiEditTool, bulkReplaceTool, deleteFileTool } from "./file-tools.js";
import { restoreFileTool } from "./restore-file-tool.js";
import { bashTool } from "./shell-tools.js";
import { processTools } from "./process-tools.js";
import { webFetchTool } from "./web-tools.js";
import { comparePagesTool } from "./compare-pages.js";
import { viewImageTool, screenCaptureTool, listMonitorsTool, cameraCaptureTool, ocrTool } from "./vision-tools.js";
import { sendVideoTool, sendImageTool } from "./media-send-tools.js";
import { showCardTool } from "./show-card.js";
import { transcribeMediaTool, readVideoFramesTool } from "./media-read-tools.js";
import { sendFileTool } from "./file-delivery-tools.js";
import { computerTool } from "./input-tools.js";
import { buildAppTool } from "./build-app.js";
import { appCheckTool } from "./app-check-tool.js";
import { appRebuildTool } from "./app-rebuild-tool.js";
import { createPageTool } from "./create-page-tool.js";
import { extractSiteAssetsTool } from "./asset-tools.js";
import { youtubeAnalyzeTool } from "./youtube-tool.js";
import { globTool } from "./glob-tool.js";
import { grepTool } from "./grep-tool.js";
import { structuralSearchTool } from "./structural-search-tool.js";
import { reviewChangesTool } from "./review-changes.js";
import { connectorCreateTool } from "./connector-tools.js";
import { connectionOptionsTool } from "./connection-options-tool.js";
import { requestSignInTool } from "./sign-in-request-tool.js";
import { appServeBackendTool } from "./dev-server-tools.js";
import { webSearchTool } from "./web-search-tool.js";
import { imageSearchTool } from "./image-search-tool.js";
import { spreadsheetTools } from "./spreadsheet-tools.js";
import { documentTools } from "./document-tools.js";
import { presentationTools } from "./presentation-tools.js";
import { pdfTools } from "./pdf-tools.js";
import { chartTools } from "./chart-tools.js";
import { brandTool } from "./brand-tool.js";
import { skinTool } from "./skin-tool.js";
import { previewTools } from "./preview-tools.js";
import { emailTools } from "./email-tools.js";
import { calendarTools } from "./calendar-tools.js";
import { telegramTools } from "./telegram-tools.js";
import { whatsappTools } from "./whatsapp-tools.js";
import { botChannelSendTools } from "./bot-channel-send-tools.js";
import { restartTools } from "./restart-tool.js";
import { updateTools } from "./update-tools.js";
import { showUnblockControlTool } from "./unblock-control-tool.js";
import { clipboardTools } from "./clipboard-tools.js";
import { sqlTools } from "./sql-tools.js";
import { taskTools } from "./task-tools.js";
import { wrapUpTool } from "./wrap-up.js";
import { planTools } from "./plan-tools.js";
import { askUserTool } from "./ask-user-tool.js";
import { codeHandoffTool } from "./code-handoff-tool.js";
import { sessionStartTool } from "./session-start-tool.js";
import { selfEditTool } from "./self-edit-tool.js";
import { runBuildPlanTool } from "../auto-build/tool.js";
import { startAppBuildTool } from "../auto-build/app-build-tool.js";
import { buildPlanStatusTool, buildPlanResumeTool } from "../auto-build/orchestrator/tools.js";
import { buildNextTool } from "../auto-build/orchestrator/build-next-tool.js";
import { holdoutWriteTool, holdoutSealTool } from "../holdout/tools.js";
import { holdoutJudgeTool } from "../auto-build/holdout-judge-tool.js";
import { deviceCheckTool } from "../auto-build/device-check-tool.js";
import { buildDecideTool } from "../auto-build/advisor/build-decide-tool.js";
import { autopilotTools } from "../autopilot/tools.js";
import { opTools } from "../ops/tools.js";
import { recallTool } from "./recall-tool.js";
import { sessionIdOf } from "../tool-execution/internal-args.js";
// Legacy skill_list/skill_run tools removed — protocol(action:'list'/'get') covers the same surface.
// SKILL.md files are still recognized as an import format via src/protocols/skill-md-parser.ts.

const _toolSearchTool = createToolSearchTool(unifiedRegistry);

export const allTools: ToolDefinition[] = applyPrompts([
  readTool, writeTool, editTool, editLinesTool, multiEditTool, bulkReplaceTool, deleteFileTool, restoreFileTool, bashTool, webFetchTool, comparePagesTool,
  globTool, grepTool, structuralSearchTool, reviewChangesTool, webSearchTool, imageSearchTool, _toolSearchTool,
  selfEditTool, recallTool, askUserTool, codeHandoffTool, sessionStartTool, runBuildPlanTool, startAppBuildTool,
  buildPlanStatusTool, buildPlanResumeTool, holdoutWriteTool, holdoutSealTool, holdoutJudgeTool, deviceCheckTool, buildDecideTool, buildNextTool,
  viewImageTool, sendVideoTool, sendImageTool, showCardTool, sendFileTool, screenCaptureTool, listMonitorsTool, cameraCaptureTool, ocrTool, computerTool,
  transcribeMediaTool, readVideoFramesTool,
  buildAppTool, appCheckTool, appRebuildTool,
  youtubeAnalyzeTool, createPageTool, extractSiteAssetsTool, connectorCreateTool, connectionOptionsTool, requestSignInTool, appServeBackendTool,
  ...processTools,
  ...spreadsheetTools, ...documentTools, ...presentationTools, ...pdfTools, ...chartTools, brandTool, skinTool, ...previewTools,
  ...emailTools, ...calendarTools, ...telegramTools, ...whatsappTools, ...botChannelSendTools, ...clipboardTools, ...sqlTools,
  ...taskTools, wrapUpTool, ...planTools, ...autopilotTools, ...opTools,
  ...restartTools, ...updateTools, showUnblockControlTool,
  {
    name: "memory_dream",
    description: "Run a memory dream now: tidy stored facts (algorithmic merge/promote) AND launch the agentic reflection that reviews raw transcripts and rewrites memory files. The deep reflection runs as background worker agents. For LLM fact-extraction from recent chunks, use memory_consolidate.",
    parameters: { type: "object", properties: {}, required: [] },
    async execute(): Promise<{ content: string }> {
      const results: string[] = [];
      try {
        const { MemoryConsolidator } = await import("../memory/cognitive/consolidation/index.js");
        const report = MemoryConsolidator.getInstance().consolidate();
        results.push(`Consolidation: merged=${report.mergedCount} promoted=${report.promotedCount} contradictions=${report.contradictionsFound}`);
      } catch (e) { results.push(`Consolidation failed: ${(e as Error).message}`); }
      try {
        const { triggerDream } = await import("../memory/dream.js");
        const r = await triggerDream({ force: true });
        if (r === null) results.push("Agentic dream: runner not available (background jobs not started).");
        else if (r.ran) results.push(`Agentic dream: launched, reviewed ${r.sessionsReviewed} session(s) across ${r.batches} batch(es).`);
        else results.push(`Agentic dream: skipped (${r.reason}).`);
      } catch (e) { results.push(`Agentic dream failed: ${(e as Error).message}`); }
      return { content: results.join("\n") };
    },
  } satisfies ToolDefinition,
  {
    name: "doctor",
    description: "Run system self-diagnostics. Checks API keys, connectivity, dependencies, config, workspace, database, and tools. Returns actionable results.",
    parameters: { type: "object", properties: {}, required: [] },
    async execute(): Promise<{ content: string }> {
      const { runDoctor, formatDoctorReport } = await import("../doctor.js");
      const report = await runDoctor();
      return { content: formatDoctorReport(report) };
    },
  } satisfies ToolDefinition,
  {
    name: "usage_report",
    description: "Get token usage and cost report. Shows spending by model, session, and time period. Use 'today' for today's costs, 'session' for current session, or 'all' for everything.",
    parameters: { type: "object", properties: { period: { type: "string", enum: ["today", "session", "week", "all"], description: "Time period for the report" }, sessionId: { type: "string", description: "Specific session ID (optional)" } }, required: [] },
    async execute(args): Promise<{ content: string }> {
      const { getUsageSummary, getTodayCost } = await import("../cost-tracker.js");
      const period = (args.period as string) || "today";
      if (period === "today") {
        const today = getTodayCost();
        return { content: `Today's usage: ${today.inputTokens.toLocaleString()} input + ${today.outputTokens.toLocaleString()} output tokens | Cost: $${today.costUsd.toFixed(2)}` };
      }
      const since = period === "week" ? Date.now() - 7 * 86400000 : undefined;
      const sessionFilter = period === "session" ? (args.sessionId as string || sessionIdOf(args)) : (args.sessionId as string | undefined);
      const summary = getUsageSummary({ since, sessionId: sessionFilter });
      const lines = [`Usage Report (${period})`, `Total: ${summary.totalInputTokens.toLocaleString()} in + ${summary.totalOutputTokens.toLocaleString()} out | $${summary.totalCostUsd.toFixed(2)}`, "", "By Model:"];
      for (const [model, data] of Object.entries(summary.byModel)) {
        lines.push(`  ${model}: ${data.input.toLocaleString()} in + ${data.output.toLocaleString()} out | $${data.cost.toFixed(4)}`);
      }
      return { content: lines.join("\n") };
    },
  } satisfies ToolDefinition,
]);

export function buildToolRegistry(): { registry: UnifiedToolRegistry; eagerTools: ToolDefinition[]; toolSearchTool: ToolDefinition; promptSection: string } {
  // Stamp every tool's `audiences` field from the canonical map before
  // registry insertion so the resolver (tool-search.ts: resolveToolsForRequest)
  // sees accurate tags. The map is the sole source of truth.
  applyAudiences(allTools);

  for (const tool of allTools) {
    if (unifiedRegistry.get(tool.name)) continue;
    // Deferred = no audiences (not visible in any per-request schema).
    // Eager = at least one audience. tool_search still indexes both.
    const defer = !tool.audiences || tool.audiences.length === 0;
    unifiedRegistry.register(tool, {
      defer,
      tags: [],
      searchHint: tool.description.slice(0, 80),
      workerReconstructible: true,
    });
  }

  const eagerTools = unifiedRegistry.getEagerTools();
  const promptSection = buildToolPromptSection(allTools);

  return { registry: unifiedRegistry, eagerTools, toolSearchTool: _toolSearchTool, promptSection };
}

export function getAllTools(): ToolDefinition[] {
  return allTools;
}
