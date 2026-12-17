import { existsSync, mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type AgentOptions } from "../../providers/types.js";
import { runAgentViaCanonical } from "../../canonical-loop/index.js";
import { stripEphemeralMessages } from "../../providers/sanitize.js";
import { extractAgentOutput } from "../../server-utils.js";
import { SecurityLayer } from "../../security/index.js";
import { loadFileAccessModeAtLeast } from "../../security/layer/index.js";
import type { LAXConfig, Session, ToolDefinition } from "../../types.js";
import type { MemoryIndex, MemoryManager } from "../../memory/index.js";
import type { SecretsStore } from "../../secrets.js";
import type { ToolPolicy } from "../../tool-policy/index.js";
import type { CronService } from "../../cron/cron-service.js";
import { cronSessionId } from "../../cron/cron-session.js";
import type { IntegrationRegistry } from "../../integrations/index.js";
import { validateMissionOutputConfirmed } from "../../cron/output-validation.js";
import { createLogger } from "../../logger.js";
import { CRON_SYSTEM_PROMPT } from "./prompts.js";
import { deniedInContext } from "../../tool-registry.js";
import { stripCronPreamble, stripSaveInstructions } from "./prompt-cleaning.js";
import { setSessionProfile, clearSessionProfile } from "../../autonomy/profile-store.js";
import { registerSessionOwner, clearSessionOwner, jobBrowserProfile, setJobExistsCheck } from "../../browser/session-owner-registry.js";
import { broadcastAll } from "../../chat-ws/index.js";
import { broadcastMissionChanges } from "../../cron/mission-changes.js";
import { closeBrowser } from "../../browser/index.js";
import { setSessionImageEngine, clearSessionImageEngine } from "../../tools/image-tools/image-engine.js";
import { remeasurePromptTelemetry } from "../../prompt-telemetry.js";
import { toolSchemaFormatForDispatch } from "../../providers/shared/tool-shape.js";
import { renderPromptSection, type RenderedPromptSection } from "../../context/system-prompt-builder.js";
import type { CronJob } from "../../cron/cron-service-types.js";
import { secretPlanPromptBlock, setJobSecretPlanSource } from "../../cron/job-secret-plan.js";
import { limitJobTools, unknownLimitTools } from "../../cron/job-tool-limit.js";
import { setSessionAllowedTools, clearSessionAllowedTools } from "../../session/policy.js";
import { runScheduledAgentJob } from "../../agents/scheduled-run.js";
import { OP_TYPE } from "../../ops/op-types.js";
import { provisionAgentWorkspace, releaseAgentWorkspace } from "../../agency/agent-workspace.js";

const logger = createLogger("server.background-jobs.cron");

/** A job's own folder: its runs work there, and its latest report lands there. */
function missionFolder(workspace: string, name: string | undefined, jobId: string): string {
  const slug = (name || jobId).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-+$/, "");
  return join(resolve(workspace), "missions", slug || jobId);
}

/** A run's system prompt, by section: the mission frame, its work folder, the
 *  integrations its tools reach, and the keys its plan lets it send (names and
 *  sites only, never values). */
function missionPromptSections(workFolder: string, integrationsContext: string, plan: CronJob["secretPlan"]): RenderedPromptSection[] {
  const keys = secretPlanPromptBlock(plan);
  return [
    renderPromptSection({ id: "scheduled-mission", label: "Scheduled Mission", type: "static", policy: "required", text: CRON_SYSTEM_PROMPT }),
    renderPromptSection({ id: "work-folder", label: "Work Folder", type: "dynamic", policy: "required", text: workFolder }),
    ...(integrationsContext ? [renderPromptSection({ id: "integrations", label: "Connected Integrations", type: "dynamic", policy: "degradable", text: integrationsContext })] : []),
    ...(keys ? [renderPromptSection({ id: "job-keys", label: "Keys This Job May Use", type: "dynamic", policy: "required", text: keys })] : []),
  ];
}

/**
 * The tools a run of a job is offered. No recursive scheduling: the tools whose
 * rows refuse a scheduled job (`deniedIn.cron`) are not offered, and the
 * security layer refuses the call if one is named anyway. Writes and shell
 * answer to the same rules as a delegated agent's (security/layer
 * WORKER_CONTEXTS), in the job's folder. A job with a tool limit is offered
 * only the tools it names (cron/job-tool-limit.ts); its session refuses the
 * rest (pinRunSession).
 */
function missionRunTools(tools: ToolDefinition[], jobId: string, limit: string[] | undefined): ToolDefinition[] {
  const schedulable = tools.filter(t => !deniedInContext(t.name, "cron"));
  const missing = unknownLimitTools(schedulable, limit);
  if (missing.length) logger.warn(`[cron] Job ${jobId}: its tool limit names tools a mission is not offered here: ${missing.join(", ")}`);
  return limitJobTools(schedulable, limit);
}

/**
 * Pin what the job decides about its run onto the run's session; released in
 * releaseRunSession, so none of it outlives the run. The job's profile decides
 * its tool approvals: without it, ask-tier tools the job needs (network-write,
 * comms, money) block unattended under the global profile. Its tool limit holds
 * at dispatch: a call by name, or a tool loaded through tool_search, outside it
 * is refused. The image tools read the job's engine off their call's session,
 * and the browser opens on the job's own profile (no saved logins) unless the
 * user let it use theirs.
 */
function pinRunSession(sessionId: string, jobId: string, job: CronJob | null | undefined): void {
  if (job?.profile) setSessionProfile(sessionId, job.profile);
  if (job?.allowedTools?.length) setSessionAllowedTools(sessionId, new Set(job.allowedTools));
  if (job?.imageEngine) setSessionImageEngine(sessionId, job.imageEngine);
  registerSessionOwner(sessionId, { browserProfile: jobBrowserProfile(jobId, job?.useSignedInBrowser) });
}

/** Undo pinRunSession. The run's browser goes with the run: its profile
 *  persists on disk, the view does not outlive the session that drove it. */
function releaseRunSession(sessionId: string, jobId: string): void {
  clearSessionProfile(sessionId);
  clearSessionAllowedTools(sessionId);
  clearSessionImageEngine(sessionId);
  void closeBrowser(sessionId).catch((e: Error) => logger.warn(`[cron] Job ${jobId}: browser close failed: ${e.message}`));
  clearSessionOwner(sessionId);
}

// 20-min default — thorough multi-source research (web_search + 3-5
// web_fetch hits) routinely runs 10-15min just on TLS + page-load time,
// leaving no headroom for the final synthesis. Old 10min default tripped
// wall-clock aborts mid-research, dropping the agent into the "no final
// assistant message" path → extractAgentOutput fell back to dumping
// raw tool results → off-topic detector flagged → report failed.
// No clock by default (owner decision, 2026-12-14): a scheduled job runs
// until it finishes, is stopped, or is found stuck, as any worker does. The
// variable still sets one where an operator wants it.
const MISSION_HARD_TIMEOUT_MS = Number(process.env.LAX_MISSION_TIMEOUT_MS) || 0;
// Buffer reserved at the END of the mission window for the post-wait
// synthesis (build the report, write to disk, classify, return).
const POST_SUB_AGENT_BUFFER_MS = 60_000;
// Floor on how long we'll wait, even when budget is tight.
const SUB_AGENT_WAIT_MIN_MS = 30_000;
const SUB_AGENT_WAIT_HARD_CAP_MS = Number(process.env.LAX_SUB_AGENT_WAIT_MS) || 0;

export interface CronRunnerDeps {
  config: LAXConfig;
  dataDir: string;
  memoryIndex: MemoryIndex;
  memoryManager: MemoryManager;
  secretsStore: SecretsStore;
  toolPolicy: ToolPolicy;
  cronService: CronService;
  integrations: IntegrationRegistry;
  allAgentTools: ToolDefinition[];
  bridgeTools: ToolDefinition[];
  cronReportsDir: string;
  getOrCreateSession: (id: string) => Session;
  saveSession: (s: Session) => Promise<void>;
}

export function registerCronRunner(deps: CronRunnerDeps): void {
  const {
    config, dataDir, memoryIndex, memoryManager, secretsStore, toolPolicy,
    cronService, integrations, allAgentTools, bridgeTools, cronReportsDir,
    getOrCreateSession, saveSession,
  } = deps;

  // Every change to the missions list reaches every open tab, and a deleted
  // job's browser profile never opens again (its run may still be stopping).
  // The vault's ladder reads a job's key plan live, so a deleted job's plan,
  // or a pair the user removed, stops the next send.
  broadcastMissionChanges(cronService, broadcastAll);
  setJobExistsCheck((jobId) => cronService.get(jobId) !== null);
  setJobSecretPlanSource((jobId) => cronService.get(jobId)?.secretPlan);
  // A job that belongs to an agent (a personal agent's scheduled job, a
  // teammate's heartbeat) runs as that agent, not through the runner below.
  cronService.onAgentJob((job) => runScheduledAgentJob(job.agent, job.prompt));

  cronService.onExecute(async (jobId, prompt, _ctx) => {
    const missionStartMs = Date.now();
    // Confine scheduled jobs to the SAME workspace the rest of the app uses
    // (config.workspace — the single source of truth, which tracks a Settings
    // workspace move). Previously this read LAX_WORKSPACE ?? ~/.lax/workspace, so
    // a user who moved their workspace had cron jobs pointed at the wrong folder.
    // File-access mode HONORS the user's global setting (floored at "workspace")
    // instead of a hardcoded literal — so if the user chose unrestricted, a
    // scheduled delete of ~/Downloads works like it does interactively.
    const cronSecurity = new SecurityLayer(config.workspace, loadFileAccessModeAtLeast("workspace"));
    // Per-run transcript session. Returned on every ExecuteResult below so the
    // run-history record can carry it (CronRunRecord.sessionId): cron sessions
    // are hidden from the sidebar and from /api/sessions/search, so the run row
    // in the cron detail view is the only remaining path back to the full
    // transcript (tool calls and all).
    const sessionId = cronSessionId(jobId);
    const cleanedPrompt = stripSaveInstructions(stripCronPreamble(prompt));
    const jobMeta = cronService.get(jobId);
    const { prepareAgentRequest } = await import("../../agent-request/index.js");
    const prepared = await prepareAgentRequest({
      channel: "cron", message: cleanedPrompt, sessionMessages: [], sessionId,
      config, dataDir, memoryIndex, memoryManager, integrations, secretsStore,
      allAgentTools, bridgeTools, skipMemory: true,
      providerOverride: jobMeta?.provider || undefined,
      modelOverride: jobMeta?.model || undefined,
    });
    // Anthropic-pin fallback: cron defaults to sonnet-4-6 instead of opus
    // for cost reasons. Only fires when the user hasn't explicitly chosen
    // a model for this job.
    const cronModel = jobMeta?.model
      ? prepared.model
      : (prepared.provider === "anthropic" || prepared.provider === "anthropic-api" ? "claude-sonnet-4-6" : prepared.model);
    const providerName = String(prepared.provider);
    const wrappedPrompt = `<scheduled_task>\n${cleanedPrompt}\n</scheduled_task>`;
    const cronTools = missionRunTools(prepared.tools, jobId, jobMeta?.allowedTools);
    const missionDir = missionFolder(config.workspace, jobMeta?.name, jobId);
    mkdirSync(missionDir, { recursive: true });
    const workspace = await provisionAgentWorkspace({
      agentId: `cron-${jobId}`, runSessionId: sessionId, security: cronSecurity, requiresWorktree: false, workRoot: missionDir, readsBeyondWorkRoot: true,
    });
    let result;
    try {
      // The connected integrations the job's tools can reach: the block the
      // prepared (main-chat) prompt carries, which the mission prompt replaces.
      const integrationsContext = integrations.getAgentContext({ reachableWith: new Set(cronTools.map((t) => t.name)) });
      const renderedPromptSections = missionPromptSections(workspace.promptBlock, integrationsContext, jobMeta?.secretPlan);
      const systemPrompt = renderedPromptSections.map((section) => section.text).join("");
      const promptTelemetry = remeasurePromptTelemetry({
        baseline: prepared.promptTelemetry,
        prompt: systemPrompt,
        tools: cronTools,
        model: cronModel,
        toolSchemaFormat: toolSchemaFormatForDispatch(
          prepared.provider,
          prepared.promptTelemetry.toolSchemaFormat,
          false,
        ),
        historyMessageCount: 0,
        sections: renderedPromptSections.map((section) => section.measurement),
      });
      const externalCancelController = new AbortController();
      cronService.registerRunAbort(jobId, externalCancelController);
      pinRunSession(sessionId, jobId, jobMeta);
      result = await runAgentViaCanonical(wrappedPrompt, [], {
        apiKey: prepared.apiKey,
        model: cronModel,
        provider: prepared.provider as AgentOptions["provider"],
        systemPrompt,
        tools: cronTools,
        security: cronSecurity,
        toolPolicy,
        sessionId,
        callContext: "cron",
        maxIterations: config.maxIterations,
        signal: externalCancelController.signal,
        wallClockMs: MISSION_HARD_TIMEOUT_MS,
        opType: OP_TYPE.scheduledMission,
        lane: "background",
        promptTelemetry,
        renderedPromptSections,
      });
    } finally {
      cronService.unregisterRunAbort(jobId);
      releaseRunSession(sessionId, jobId);
      releaseAgentWorkspace(workspace, cronSecurity, sessionId);
    }
    const session = getOrCreateSession(sessionId);
    session.messages = stripEphemeralMessages(result.messages).filter(m => m.role !== "system"); session.updatedAt = Date.now(); saveSession(session);
    let output = extractAgentOutput(result.messages);
    const spawnNameRe = /^(agent_spawn|delegate)$/;
    const hasSpawn = result.messages.some(m => {
      if (m.role !== "assistant" || !Array.isArray(m.content)) return false;
      return (m.content as Array<{ type?: string; name?: string }>).some(b => b?.type === "tool_use" && typeof b.name === "string" && spawnNameRe.test(b.name));
    });
    if (hasSpawn) {
      try {
        const { Handler } = await import("../../agency/handler.js");
        const handler = Handler.getInstance();
        const subWaitStart = Date.now();
        // Budget-aware wait. Sub-agents have until the mission's overall
        // budget runs out (minus the synthesis buffer), not an arbitrary
        // 5min ceiling.
        const elapsed = subWaitStart - missionStartMs;
        // With no mission clock its sub-agents are waited for until they end.
        const remaining = MISSION_HARD_TIMEOUT_MS > 0 ? MISSION_HARD_TIMEOUT_MS - elapsed - POST_SUB_AGENT_BUFFER_MS : Infinity;
        let waitMs = Math.max(SUB_AGENT_WAIT_MIN_MS, remaining);
        if (SUB_AGENT_WAIT_HARD_CAP_MS > 0) waitMs = Math.min(waitMs, SUB_AGENT_WAIT_HARD_CAP_MS);
        logger.info(`[cron] Job ${jobId}: waiting up to ${(waitMs/1000).toFixed(0)}s for ${1}+ sub-agent(s) to finish (mission elapsed ${(elapsed/1000).toFixed(0)}s${MISSION_HARD_TIMEOUT_MS > 0 ? ` of ${(MISSION_HARD_TIMEOUT_MS/1000).toFixed(0)}s budget` : ", no clock"})`);
        const subResults = await handler.waitForSessionAgents(sessionId, waitMs);
        const subWaitMs = Date.now() - subWaitStart;
        if (subResults.length > 0) {
          const subOutput = subResults.join("\n\n---\n\n");
          output = subOutput.length > output.length ? subOutput : output + "\n\n---\n\n" + subOutput;
          logger.info(`[cron] Job ${jobId}: collected ${subResults.length} sub-agent result(s) in ${subWaitMs}ms`);
        } else if (subWaitMs >= waitMs - 500) {
          logger.warn(`[cron] Job ${jobId}: sub-agent wait timed out after ${subWaitMs}ms (budget exhausted) — any in-flight sub-agent output is dropped`);
        }
      } catch (e) { logger.warn(`[cron] Sub-agent wait error:`, (e as Error).message); }
    }
    if (!output) {
      logger.error(`[cron] Job ${jobId} produced no output (stopReason: ${result.stopReason})`);
      return {
        output: "ERROR: Agent produced no output — check provider/model config",
        status: "error",
        errorMessage: `no output (stopReason: ${result.stopReason})`,
        provider: providerName, model: cronModel, sessionId,
      };
    }
    const trimmed = output.trim();
    const stopReason = result.stopReason || "unknown";
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const jobDir = join(cronReportsDir, jobId);
    if (!existsSync(jobDir)) mkdirSync(jobDir, { recursive: true });
    const job = cronService.get(jobId);
    const validation = await validateMissionOutputConfirmed(cleanedPrompt, trimmed, stopReason);
    // Salvage rule (mirrors src/ops/worker-entry.ts classifyOpResult):
    // judge by evidence — if the agent produced substantive content that
    // passes refusal/topic/length/truncation checks, ship it to canonical
    // even when the terminal stopReason is "error".
    if (!validation.valid && !validation.contentValid) {
      const reason = validation.reason!;
      const failedDir = join(jobDir, "failed");
      if (!existsSync(failedDir)) mkdirSync(failedDir, { recursive: true });
      const failedPath = join(failedDir, `${ts}.md`);
      const failedContent = `# FAILED — ${job?.name || jobId} — ${new Date().toLocaleString()}\n\nReason: ${reason}\nstopReason: ${stopReason}\n\n## Prompt\n\n\`\`\`\n${cleanedPrompt}\n\`\`\`\n\n## Raw agent output\n\n\`\`\`\n${trimmed}\n\`\`\`\n`;
      writeFileSync(failedPath, failedContent, "utf-8");
      try { appendFileSync(join(cronReportsDir, "_failures.log"), `${new Date().toISOString()}\t${job?.name || ""}\t${jobId}\tstop=${stopReason}\t${reason}\n`, "utf-8"); } catch {}
      logger.error(`[cron] Job ${jobId} (${job?.name || "?"}) FAILED quality gate — ${reason}; postmortem at ${failedPath}; canonical report NOT written`);
      return {
        output: `FAILED: ${reason}`,
        status: "failed",
        errorMessage: reason,
        provider: providerName, model: cronModel, sessionId,
      };
    }
    const salvaged = !validation.valid && validation.contentValid;
    const reportPath = join(jobDir, `${ts}.md`);
    const salvageBanner = salvaged ? `\n\n> Note: terminal stopReason was \`${stopReason}\` — content checks passed, salvaged to canonical.\n` : "";
    const reportContent = `# ${job?.name || jobId} — ${new Date().toLocaleDateString()}${salvageBanner}\n\n${output}`;
    // Wrap the canonical report write so a disk error surfaces as a real
    // run failure instead of being silently swallowed.
    try {
      writeFileSync(reportPath, reportContent, "utf-8");
    } catch (e) {
      const msg = `disk-write failed: ${(e as Error).message}`;
      logger.error(`[cron] Job ${jobId} report save to ${reportPath} FAILED: ${msg}`);
      return {
        output: `ERROR: report write failed — ${msg}`,
        status: "error",
        errorMessage: msg,
        provider: providerName, model: cronModel, sessionId,
      };
    }
    // workspace/missions mirror write is best-effort — canonical report at
    // reportPath above is the source of truth.
    try {
      writeFileSync(join(missionDir, "latest.md"), reportContent, "utf-8");
    } catch (e) {
      logger.warn(`[cron] Job ${jobId} workspace mirror write to ${missionDir} failed (canonical at ${reportPath} OK): ${(e as Error).message}`);
    }
    if (salvaged) {
      try { appendFileSync(join(cronReportsDir, "_failures.log"), `${new Date().toISOString()}\t${job?.name || ""}\t${jobId}\tstop=${stopReason}\tSALVAGED ${trimmed.length} chars to canonical\n`, "utf-8"); } catch {}
      logger.warn(`[cron] Job ${jobId} (${job?.name || "?"}) salvaged: stopReason=${stopReason} but ${trimmed.length} chars passed content checks — saved to ${reportPath}`);
    } else {
      logger.info(`[cron] Report saved: ${reportPath}`);
    }
    return {
      output: output.slice(0, 500), reportPath,
      status: "success",
      provider: providerName, model: cronModel, sessionId,
    };
  });
}
