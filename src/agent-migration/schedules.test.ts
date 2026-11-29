// A scheduled job comes over only as a mission the scheduler can actually
// run; anything else is reported with the reason, never approximated.
import { describe, expect, it } from "vitest";
import { isValidSchedule } from "../cron/cron-parser.js";
import { hermesJob, openClawJob, sortJobs } from "./schedules.js";

const future = Date.now() + 3 * 24 * 3600_000;

describe("Hermes Agent jobs", () => {
  it("a cron job keeps its expression and prompt", () => {
    expect(hermesJob({ id: "j1", name: "Morning brief", prompt: "Summarize my inbox", schedule: { kind: "cron", expr: "0 8 * * 1-5" } }))
      .toEqual({ name: "Morning brief", schedule: "0 8 * * 1-5", prompt: "Summarize my inbox" });
  });

  it("an interval becomes minutes, and the skills a job ran with are named in its prompt", () => {
    expect(hermesJob({ name: "Check builds", prompt: "Look at CI", skills: ["github", " "], schedule: { kind: "interval", minutes: 90 } }))
      .toEqual({ name: "Check builds", schedule: "90m", prompt: "Look at CI\n\nUse these skills: github." });
  });

  it("a one-time job still ahead becomes a run-once date; one in the past is left behind", () => {
    const ahead = hermesJob({ name: "Renew passport", prompt: "Remind me", schedule: { kind: "once", run_at: new Date(future).toISOString() } });
    expect(ahead).toMatchObject({ name: "Renew passport", once: true });
    expect(isValidSchedule((ahead as { schedule: string }).schedule)).toBe(true);
    expect(hermesJob({ name: "Old", prompt: "x", schedule: { kind: "once", run_at: "2020-01-01T00:00:00Z" } }))
      .toEqual({ what: "Old", reason: "it was a one-time job and its time has passed" });
  });

  it("a script job, an empty prompt, an oversized prompt and a six-field schedule are each refused with why", () => {
    expect(hermesJob({ name: "Backup", script: "backup.sh", no_agent: true, schedule: { kind: "cron", expr: "0 3 * * *" } }))
      .toEqual({ what: "Backup", reason: "it runs a script, not a prompt" });
    expect(hermesJob({ name: "Empty", prompt: "  ", schedule: { kind: "cron", expr: "0 3 * * *" } }))
      .toEqual({ what: "Empty", reason: "it has no prompt to run" });
    expect(hermesJob({ name: "Long", prompt: "x".repeat(5001), schedule: { kind: "cron", expr: "0 3 * * *" } }))
      .toMatchObject({ what: "Long", reason: expect.stringContaining("5001 characters") });
    expect(hermesJob({ name: "Yearly", prompt: "x", schedule: { kind: "cron", expr: "0 3 1 1 * 2027" } }))
      .toMatchObject({ what: "Yearly", reason: expect.stringContaining("not one Agent X can run") });
  });
});

describe("OpenClaw jobs", () => {
  it("an agent turn on a cron schedule keeps its timezone", () => {
    expect(openClawJob({ id: "a", name: "Standup notes", schedule: { kind: "cron", expr: "30 9 * * *", tz: "Europe/Lisbon" }, payload: { kind: "agentTurn", message: "Draft standup notes" } }))
      .toEqual({ name: "Standup notes", schedule: "30 9 * * *", prompt: "Draft standup notes", tz: "Europe/Lisbon" });
  });

  it("a timezone the scheduler does not know is dropped rather than failing the job", () => {
    expect(openClawJob({ name: "x", schedule: { kind: "cron", expr: "30 9 * * *", tz: "Mars/Olympus" }, payload: { kind: "systemEvent", text: "ping" } }))
      .toEqual({ name: "x", schedule: "30 9 * * *", prompt: "ping" });
  });

  it("a repeat interval is written in the largest whole unit", () => {
    const every = (everyMs: number) => (openClawJob({ name: "x", schedule: { kind: "every", everyMs }, payload: { kind: "agentTurn", message: "go" } }) as { schedule: string }).schedule;
    expect([every(7_200_000), every(900_000), every(45_000)]).toEqual(["2h", "15m", "45s"]);
  });

  it("the older file shape is read too: jobId, schedule.cron, atMs", () => {
    expect(openClawJob({ jobId: "legacy", schedule: { kind: "cron", cron: "0 7 * * *" }, payload: { kind: "agentTurn", message: "wake" } }))
      .toEqual({ name: "legacy", schedule: "0 7 * * *", prompt: "wake" });
    expect(openClawJob({ name: "later", schedule: { kind: "at", atMs: future }, payload: { kind: "agentTurn", message: "go" } }))
      .toMatchObject({ name: "later", once: true });
  });

  it("a job that runs something other than a prompt, or on an event, is refused with why", () => {
    expect(openClawJob({ name: "cmd", schedule: { kind: "cron", expr: "0 7 * * *" }, payload: { kind: "command", command: "ls" } }))
      .toEqual({ what: "cmd", reason: 'it runs a "command" payload, not a prompt' });
    expect(openClawJob({ name: "hook", schedule: { kind: "on-exit" }, payload: { kind: "agentTurn", message: "go" } }))
      .toEqual({ what: "hook", reason: 'its schedule kind "on-exit" is not one Agent X can run' });
  });
});

describe("sortJobs", () => {
  it("separates the jobs that come over from the ones that do not, and keeps one job per name", () => {
    const job = { name: "a", schedule: "1h", prompt: "p" };
    expect(sortJobs([job, { ...job, prompt: "second copy" }, { what: "b", reason: "it has no prompt to run" }])).toEqual({
      jobs: [job],
      skipped: [{ what: 'scheduled job "b"', reason: "it has no prompt to run" }],
    });
  });
});
