import { existsSync, mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import type { CronService } from "../../cron/cron-service.js";
import type { ExecuteResult } from "../../cron/cron-service-types.js";
import { validateMissionOutputConfirmed } from "../../cron/output-validation.js";
import { createLogger } from "../../logger.js";

const logger = createLogger("server.background-jobs.cron");

export interface FinishedMission {
  cronService: CronService;
  cronReportsDir: string;
  /** The job's own folder, which gets a copy of its latest report. */
  missionDir: string;
  jobId: string;
  /** The task as the run was given it, which the output is checked against. */
  prompt: string;
  output: string;
  stopReason: string;
  /** What the run ran on and its transcript session, for the run record. */
  ranAs: Required<Pick<ExecuteResult, "provider" | "model" | "sessionId">>;
}

/** Judge a finished run's output and file it: a report when it passes the
 *  quality gate, a postmortem under failed/ when it does not. */
export async function fileMissionReport(mission: FinishedMission): Promise<ExecuteResult> {
  const { cronService, cronReportsDir, missionDir, jobId, prompt, output, stopReason, ranAs } = mission;
  const trimmed = output.trim();
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const jobDir = join(cronReportsDir, jobId);
  if (!existsSync(jobDir)) mkdirSync(jobDir, { recursive: true });
  const job = cronService.get(jobId);
  const validation = await validateMissionOutputConfirmed(prompt, trimmed, stopReason);
  // Salvage rule (mirrors src/ops/worker-entry.ts classifyOpResult):
  // judge by evidence — if the agent produced substantive content that
  // passes refusal/topic/length/truncation checks, ship it to canonical
  // even when the terminal stopReason is "error".
  if (!validation.valid && !validation.contentValid) {
    const reason = validation.reason!;
    const failedDir = join(jobDir, "failed");
    if (!existsSync(failedDir)) mkdirSync(failedDir, { recursive: true });
    const failedPath = join(failedDir, `${ts}.md`);
    const failedContent = `# FAILED — ${job?.name || jobId} — ${new Date().toLocaleString()}\n\nReason: ${reason}\nstopReason: ${stopReason}\n\n## Prompt\n\n\`\`\`\n${prompt}\n\`\`\`\n\n## Raw agent output\n\n\`\`\`\n${trimmed}\n\`\`\`\n`;
    writeFileSync(failedPath, failedContent, "utf-8");
    try { appendFileSync(join(cronReportsDir, "_failures.log"), `${new Date().toISOString()}\t${job?.name || ""}\t${jobId}\tstop=${stopReason}\t${reason}\n`, "utf-8"); } catch {}
    logger.error(`[cron] Job ${jobId} (${job?.name || "?"}) FAILED quality gate — ${reason}; postmortem at ${failedPath}; canonical report NOT written`);
    return {
      output: `FAILED: ${reason}`,
      status: "failed",
      errorMessage: reason,
      ...ranAs,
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
      ...ranAs,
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
    ...ranAs,
  };
}
