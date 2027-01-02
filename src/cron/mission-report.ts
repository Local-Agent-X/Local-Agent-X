/**
 * Where a scheduled job's finished run goes: its report into the job's folder
 * of reports, or, when the run did not finish, a postmortem beside them.
 *
 * Which of the two is agents/result-guard.ts's verdict, made from how the run
 * ended. Nothing here reads the report's wording. A keyword gate used to
 * (refusal phrases, "saved to x.md", a length floor, the share of the prompt's
 * words in the report): it failed a job's one-line status report as
 * "off-topic" on 2026-12-16 and 2026-12-21, the report the job's own prompt
 * asked for, and each failed report was withheld and counted toward pausing
 * the job. A report that passed those checks after a run that did not finish
 * was filed as a success ("salvaged"); a run that did not finish is now
 * always the failure, with everything it wrote kept in its postmortem.
 */
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parkedCallsNote } from "../canonical-loop/public/parked-calls.js";
import { finishedRunFailure, type FinishedRunFailure } from "../agents/result-guard.js";
import { createLogger } from "../logger.js";
import type { ExecuteResult } from "./cron-service-types.js";
import { redactCredentials } from "../security/secrets/index.js";

const logger = createLogger("cron.mission-report");

export interface FinishedMission {
  jobId: string;
  /** The job's name, when it still exists. */
  jobName?: string;
  prompt: string;
  /** What the run wrote, its sub-agents' output joined in. Not empty. */
  output: string;
  /** Why the run did not finish (canonical-loop agentRunShortfall), or null when it ended on its own. */
  shortfall: string | null;
  /** One of its tool calls landed a change (AgentTurn.committedWork). */
  committedWork: boolean;
  /** The tools of its calls that were held for the user's yes and never ran (AgentTurn.parkedCalls). */
  parkedCalls?: readonly string[];
  stopReason: string;
  /** The commands of programs the run started that were still running when it
   *  ended (tools/process-session.ts programsStillRunning). */
  stillRunning: readonly string[];
  /** Every job's reports, a folder per job. */
  reportsDir: string;
  /** The job's own work folder, which keeps a copy of its latest report. */
  missionDir: string;
}

/**
 * What the reader of a report is told that the run could not have told them:
 * it ended with a program of its own still running. A fact, stated under the
 * title; whether that is a job left half done or a download left to finish is
 * the reader's to judge. (The run of 2026-12-23 ended while it was still
 * polling its store refresh; the keyword gate failed it for a reason that had
 * nothing to do with that.)
 */
export function stillRunningNote(commands: readonly string[]): string {
  if (commands.length === 0) return "";
  const named = commands.map((c) => `\`${c.replace(/\s+/g, " ").slice(0, 120)}\``).join(", ");
  return `\n\n> Note: this run ended while ${commands.length === 1 ? "a program it started was" : "programs it started were"} still running: ${named}.\n`;
}

function failureReason(failure: FinishedRunFailure): string {
  return failure.kind === "unfinished" ? `the run did not finish: ${failure.why}` : `the run changed nothing and wrote no report (${failure.why})`;
}

/** File a finished run: the report where the job's reports go, or the postmortem. */
export function fileMissionReport(m: FinishedMission): Pick<ExecuteResult, "output" | "status" | "errorMessage" | "reportPath"> {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const jobDir = join(m.reportsDir, m.jobId);
  const label = m.jobName || m.jobId;
  const logLine = (what: string) => {
    try { appendFileSync(join(m.reportsDir, "_failures.log"), `${new Date().toISOString()}\t${m.jobName || ""}\t${m.jobId}\tstop=${m.stopReason}\t${what}\n`, "utf-8"); } catch { /* the log is a convenience: the postmortem below is the record */ }
  };
  const failure = finishedRunFailure(m, m.output);
  if (failure) {
    const reason = failureReason(failure);
    const failedDir = join(jobDir, "failed");
    if (!existsSync(failedDir)) mkdirSync(failedDir, { recursive: true });
    const failedPath = join(failedDir, `${ts}.md`);
    writeFileSync(failedPath, `# FAILED — ${label} — ${new Date().toLocaleString()}\n\nReason: ${reason}\nstopReason: ${m.stopReason}\n\n## Prompt\n\n\`\`\`\n${m.prompt}\n\`\`\`\n\n## Raw agent output\n\n\`\`\`\n${m.output.trim()}\n\`\`\`\n`, "utf-8");
    logLine(reason);
    logger.error(`[cron] Job ${m.jobId} (${label}) failed: ${reason}; postmortem at ${failedPath}; no report filed`);
    return { output: `FAILED: ${reason}`, status: "failed", errorMessage: reason };
  }
  if (!existsSync(jobDir)) mkdirSync(jobDir, { recursive: true });
  const reportPath = join(jobDir, `${ts}.md`);
  const waiting = parkedCallsNote(m.parkedCalls ?? []);
  const reportContent = `# ${label} — ${new Date().toLocaleDateString()}${stillRunningNote(m.stillRunning)}${waiting ? `\n\n> ${waiting}\n` : ""}\n\n${m.output}`;
  // A disk error is the run's failure, not a report that silently never landed.
  try {
    writeFileSync(reportPath, reportContent, "utf-8");
  } catch (e) {
    // What the run's record says goes to the phone and the inbox; where it was to go is the log's.
    const msg = `disk-write failed: ${(e as NodeJS.ErrnoException).code ?? "unknown error"}`;
    logger.error(`[cron] Job ${m.jobId} report save to ${reportPath} FAILED: ${(e as Error).message}`);
    return { output: `ERROR: report write failed — ${msg}`, status: "error", errorMessage: msg };
  }
  // The copy in the job's work folder is best-effort: the one above is the record.
  try {
    writeFileSync(join(m.missionDir, "latest.md"), reportContent, "utf-8");
  } catch (e) {
    logger.warn(`[cron] Job ${m.jobId} copy of its report to ${m.missionDir} failed (the report at ${reportPath} is fine): ${(e as Error).message}`);
  }
  logger.info(`[cron] Report saved: ${reportPath}`);
  return { output: `${waiting ? `${waiting}\n\n` : ""}${redactCredentials(m.output).slice(0, 500)}`, reportPath, status: "success" };
}
