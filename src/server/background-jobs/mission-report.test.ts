import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { validateMissionOutputConfirmed } = vi.hoisted(() => ({ validateMissionOutputConfirmed: vi.fn() }));
vi.mock("../../cron/output-validation.js", () => ({ validateMissionOutputConfirmed }));

import { fileMissionReport } from "./mission-report.js";

const ranAs = { provider: "anthropic", model: "m-1", sessionId: "cron-job-1-1" };
let root: string;
let missionDir: string;
let cronReportsDir: string;

beforeEach(() => {
  vi.clearAllMocks();
  root = mkdtempSync(join(tmpdir(), "lax-mission-report-"));
  missionDir = join(root, "mission");
  cronReportsDir = join(root, "reports");
  mkdirSync(missionDir);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const file = (output: string, stopReason = "end_turn") => fileMissionReport({
  cronService: { get: () => ({ id: "job-1", name: "Daily research" }) } as never,
  cronReportsDir, missionDir, jobId: "job-1", prompt: "research the market", output, stopReason, ranAs,
});
const failuresLog = () => join(cronReportsDir, "_failures.log");

describe("filing a finished mission's report", () => {
  it("saves a valid report, copies it to the job's folder, and returns its first 500 characters", async () => {
    validateMissionOutputConfirmed.mockResolvedValue({ valid: true, contentValid: true });
    const output = `  ${"x".repeat(600)}`;
    const filed = await file(output);
    expect(validateMissionOutputConfirmed).toHaveBeenCalledWith("research the market", output.trim(), "end_turn");
    expect(filed).toEqual({ output: output.slice(0, 500), reportPath: filed.reportPath, status: "success", ...ranAs });
    const report = readFileSync(filed.reportPath!, "utf-8");
    expect(report.startsWith("# Daily research — ")).toBe(true);
    expect(report.endsWith(`\n\n${output}`)).toBe(true);
    expect(readFileSync(join(missionDir, "latest.md"), "utf-8")).toBe(report);
    expect(existsSync(failuresLog())).toBe(false);
  });

  it("files rejected output as a postmortem and writes no report", async () => {
    validateMissionOutputConfirmed.mockResolvedValue({ valid: false, contentValid: false, reason: "off topic" });
    expect(await file("cats")).toEqual({ output: "FAILED: off topic", status: "failed", errorMessage: "off topic", ...ranAs });
    expect(readdirSync(join(cronReportsDir, "job-1"))).toEqual(["failed"]);
    const [postmortem] = readdirSync(join(cronReportsDir, "job-1", "failed"));
    const text = readFileSync(join(cronReportsDir, "job-1", "failed", postmortem), "utf-8");
    expect(text).toContain("Reason: off topic\nstopReason: end_turn");
    expect(text).toContain("## Prompt\n\n```\nresearch the market\n```");
    expect(text).toContain("## Raw agent output\n\n```\ncats\n```");
    expect(readFileSync(failuresLog(), "utf-8")).toContain("\tDaily research\tjob-1\tstop=end_turn\toff topic\n");
    expect(existsSync(join(missionDir, "latest.md"))).toBe(false);
  });

  it("salvages good content from a run that stopped on an error, and says so", async () => {
    validateMissionOutputConfirmed.mockResolvedValue({ valid: false, contentValid: true, reason: "stopReason=error" });
    const filed = await file("good content", "error");
    expect(filed.status).toBe("success");
    expect(readFileSync(filed.reportPath!, "utf-8")).toContain("> Note: terminal stopReason was `error`");
    expect(readFileSync(failuresLog(), "utf-8")).toContain("\tstop=error\tSALVAGED 12 chars to canonical\n");
  });

  it("still succeeds when the copy in the job's folder cannot be written", async () => {
    validateMissionOutputConfirmed.mockResolvedValue({ valid: true, contentValid: true });
    rmSync(missionDir, { recursive: true });
    writeFileSync(missionDir, "a file, not a folder");
    const filed = await file("content");
    expect(filed.status).toBe("success");
    expect(existsSync(filed.reportPath!)).toBe(true);
  });
});
