import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileMissionReport, stillRunningNote, type FinishedMission } from "./mission-report.js";
import { REPORT_WORDS } from "../agents/report-words.test-helper.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lax-mission-report-"));
  mkdirSync(join(root, "mission"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const PROMPT = "Refresh the data files for the tracker app. Report one line: the as-of date, games with odds, and the store result.";

function mission(over: Partial<FinishedMission>): FinishedMission {
  return {
    jobId: "cron_job1", jobName: "tracker-daily-data", prompt: PROMPT, output: "As of 12/20/2026 | Odds: 78/78 games.",
    shortfall: null, committedWork: true, stopReason: "end_turn", stillRunning: [],
    reportsDir: join(root, "reports"), missionDir: join(root, "mission"), ...over,
  };
}

describe("fileMissionReport", () => {
  // The job's prompt asks for one line. A keyword gate failed that line as
  // "off-topic" (2/25 of the prompt's words in it) on 2026-12-21, withheld
  // it, and counted the run toward pausing the job.
  it("files the one-line report its prompt asked for, as a success", () => {
    const output = "As of 12/20/2026 | Odds: 78/78 games | Store finder blocked (HTTP 403); retries exceeded the 20-minute limit, previous list retention unconfirmed.";
    const filed = fileMissionReport(mission({ output }));
    expect(filed).toMatchObject({ status: "success", output });
    expect(filed.errorMessage).toBeUndefined();
    expect(readFileSync(filed.reportPath!, "utf-8")).toContain(output);
    expect(readFileSync(join(root, "mission", "latest.md"), "utf-8")).toContain(output);
    expect(existsSync(join(root, "reports", "cron_job1", "failed"))).toBe(false);
  });

  it("files every report of a run that ended on its own, whatever it says, whole", () => {
    for (const committedWork of [true, false]) {
      for (const output of REPORT_WORDS) {
        const filed = fileMissionReport(mission({ output, committedWork, jobId: `cron_${committedWork}_${REPORT_WORDS.indexOf(output)}` }));
        expect(filed.status, output.slice(0, 50)).toBe("success");
        expect(readFileSync(filed.reportPath!, "utf-8").endsWith(`\n\n${output}`), output.slice(0, 50)).toBe(true);
      }
    }
    expect(existsSync(join(root, "reports", "_failures.log"))).toBe(false);
  });

  it("fails every run that did not finish, whatever it wrote, and keeps what it wrote in a postmortem", () => {
    for (const output of REPORT_WORDS) {
      const jobId = `cron_cut_${REPORT_WORDS.indexOf(output)}`;
      const filed = fileMissionReport(mission({ output, jobId, shortfall: "the run stopped before finishing (step limit or checkpoint)", stopReason: "max_iterations" }));
      expect(filed, output.slice(0, 50)).toEqual({
        output: "FAILED: the run did not finish: the run stopped before finishing (step limit or checkpoint)",
        status: "failed",
        errorMessage: "the run did not finish: the run stopped before finishing (step limit or checkpoint)",
      });
      const failedDir = join(root, "reports", jobId, "failed");
      const postmortem = readFileSync(join(failedDir, readdirSync(failedDir)[0]), "utf-8");
      expect(postmortem).toContain(output.trim());
      expect(postmortem).toContain(PROMPT);
      expect(readdirSync(join(root, "reports", jobId))).toEqual(["failed"]);
    }
    expect(readFileSync(join(root, "reports", "_failures.log"), "utf-8").split("\n").filter(Boolean)).toHaveLength(REPORT_WORDS.length);
  });

  it("fails a run that changed nothing and wrote nothing but a status marker", () => {
    expect(fileMissionReport(mission({ output: "[Agent timed out]", committedWork: false }))).toMatchObject({ status: "failed" });
    expect(fileMissionReport(mission({ output: "[Agent timed out]", committedWork: true, jobId: "cron_wrote" }))).toMatchObject({ status: "success" });
  });

  // 2026-12-23: the run ended while it was still polling a store refresh it
  // had started. That is what was wrong with it, and it is a fact.
  it("says under the title when the run ended with a program of its own still running", () => {
    const filed = fileMissionReport(mission({ output: "Waiting for the cooldown. Will check again shortly:", stillRunning: ["node fetch-stores.mjs"] }));
    expect(filed.status).toBe("success");
    const report = readFileSync(filed.reportPath!, "utf-8");
    expect(report).toContain("> Note: this run ended while a program it started was still running: `node fetch-stores.mjs`.");
    expect(report.indexOf("> Note:")).toBeLessThan(report.indexOf("Waiting for the cooldown"));
  });
});

describe("a job whose calls were held for the user's yes", () => {
  it("files its report as a success, and says above it and in the run's line what is waiting", () => {
    const filed = fileMissionReport(mission({ output: "Sent the digest.", parkedCalls: ["email_send"] }));
    expect(filed.status).toBe("success");
    const report = readFileSync(filed.reportPath!, "utf-8");
    for (const text of [report, filed.output]) {
      expect(text).toContain("these calls did not run and were put in the user's inbox for their approval: email_send");
      expect(text.indexOf("did not run")).toBeLessThan(text.indexOf("Sent the digest."));
    }
  });
});

describe("stillRunningNote", () => {
  it("is nothing when nothing was left running, and names each program when some were", () => {
    expect(stillRunningNote([])).toBe("");
    expect(stillRunningNote(["npm run dev", "node  watch.mjs\n--all"])).toBe("\n\n> Note: this run ended while programs it started were still running: `npm run dev`, `node watch.mjs --all`.\n");
  });
});
