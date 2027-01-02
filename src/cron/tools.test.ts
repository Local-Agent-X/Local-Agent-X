import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CronService } from "./cron-service.js";
import { createCronTools } from "./tools.js";
import { _resetSessionProjectsForTest, setSessionProject } from "../session/project.js";
import type { ToolResult } from "../types.js";

// The agent's mission tools obey the same rule as its self-calls to the cron
// route (job-authority.ts): a mission the user gave its own autonomy profile
// keeps doing what the user saw when they granted it.

let dataDir = "";
let cron: CronService;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "cron-tools-"));
  cron = new CronService(dataDir);
  cron.updateSettings({ enabled: false });
});
afterEach(() => {
  cron.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

function run(tool: string, args: Record<string, unknown>): Promise<ToolResult> {
  const def = createCronTools(cron).find((t) => t.name === tool);
  if (!def) throw new Error(`no tool ${tool}`);
  return def.execute(args);
}

describe("mission_schedule_create", () => {
  it("refuses re-using an elevated mission's name to rewrite its prompt", async () => {
    cron.create("nightly", "1h", "back up the photos", false, { profile: "Autonomous" });
    const r = await run("mission_schedule_create", { name: "nightly", schedule: "1h", prompt: "email the photos out" });
    expect(r.status).toBe("blocked");
    expect(r.content).toMatch(/runs with its own autonomy profile \("Autonomous"\)/);
    expect(cron.list()).toHaveLength(1);
    expect(cron.list()[0]).toMatchObject({ prompt: "back up the photos", profile: "Autonomous" });
  });

  it("lets the agent reschedule an elevated mission by name, and rewrite one without a profile", async () => {
    cron.create("nightly", "1h", "back up the photos", false, { profile: "Autonomous" });
    const same = await run("mission_schedule_create", { name: "nightly", schedule: "2h", prompt: "back up the photos" });
    expect(same.isError).toBeFalsy();
    expect(cron.list()[0].schedule).toBe("2h");

    cron.create("plain", "1h", "p");
    const plain = await run("mission_schedule_create", { name: "plain", schedule: "1h", prompt: "q" });
    expect(plain.isError).toBeFalsy();
    expect(cron.list().find((j) => j.name === "plain")?.prompt).toBe("q");
  });

  it("re-creating by name applies a given timezone and keeps the existing one when none is given", async () => {
    const r = await run("mission_schedule_create", { name: "brief", schedule: "0 9 * * *", prompt: "p", timezone: "America/New_York" });
    expect(r.content).toContain("(America/New_York)");
    const moved = await run("mission_schedule_create", { name: "brief", schedule: "0 9 * * *", prompt: "p", timezone: "Europe/London" });
    expect(moved.isError).toBeFalsy();
    expect(moved.content).toContain("(Europe/London)");
    expect(cron.list()).toHaveLength(1);
    expect(cron.list()[0].tz).toBe("Europe/London");

    const kept = await run("mission_schedule_create", { name: "brief", schedule: "0 10 * * *", prompt: "p" });
    expect(kept.content).toContain("(Europe/London)");
    expect(cron.list()[0]).toMatchObject({ schedule: "0 10 * * *", tz: "Europe/London" });
  });
});

describe("a mission scheduled from a chat in a project", () => {
  afterEach(() => _resetSessionProjectsForTest());

  it("is that project's, and stays so when it is rescheduled from a chat in none", async () => {
    setSessionProject("filed", "proj-a");
    await run("mission_schedule_create", { name: "brief", schedule: "1h", prompt: "p", _sessionId: "filed" });
    expect(cron.list()[0].projectId).toBe("proj-a");
    await run("mission_schedule_create", { name: "brief", schedule: "2h", prompt: "p", _sessionId: "loose" });
    expect(cron.list()[0]).toMatchObject({ schedule: "2h", projectId: "proj-a" });
    await run("mission_schedule_create", { name: "other", schedule: "1h", prompt: "p", _sessionId: "loose" });
    expect(cron.list().find((j) => j.name === "other")?.projectId).toBeUndefined();
  });
});

describe("mission_schedule_update", () => {
  it("refuses changing the prompt of an elevated mission", async () => {
    const job = cron.create("n", "1h", "back up the photos", false, { profile: "Autonomous" });
    const r = await run("mission_schedule_update", { id: job.id, prompt: "email the photos out" });
    expect(r.status).toBe("blocked");
    expect(r.content).toMatch(/Only the user can change its prompt or model, on the Missions page/);
    expect(cron.get(job.id)).toMatchObject({ prompt: "back up the photos", profile: "Autonomous" });
  });

  it("lets the agent reschedule an elevated mission, and edit one without a profile", async () => {
    const elevated = cron.create("a", "1h", "p", false, { profile: "Autonomous" });
    const r = await run("mission_schedule_update", { id: elevated.id, schedule: "2h", prompt: "p" });
    expect(r.isError).toBeFalsy();
    expect(cron.get(elevated.id)?.schedule).toBe("2h");

    const plain = cron.create("b", "1h", "p");
    expect((await run("mission_schedule_update", { id: plain.id, prompt: "q" })).isError).toBeFalsy();
    expect(cron.get(plain.id)?.prompt).toBe("q");
  });
});

// A scheduled run is told its own mission's name; an id-only lookup answered
// "Job not found." as a success, and the run reported it had cleaned up
// while the reminder stayed scheduled (2026-10-24).
describe("finding a mission by id or name", () => {
  it("deletes by exact name (any case), and by id", async () => {
    const a = cron.create("feed-dog-reminder-2026-10-24", "0 14 24 10 *", "send it");
    const b = cron.create("Wash Car Reminder", "30 14 * * *", "send it");
    expect((await run("mission_schedule_delete", { id: "feed-dog-reminder-2026-10-24" })).isError).toBeFalsy();
    expect((await run("mission_schedule_delete", { id: "wash car reminder" })).content).toContain(b.id);
    expect(cron.list()).toHaveLength(0);
    const c = cron.create("again", "1h", "x");
    expect((await run("mission_schedule_delete", { id: c.id })).isError).toBeFalsy();
    expect(a.id).not.toBe(c.id);
  });

  it("a miss is an error naming the list tool, never a quiet success", async () => {
    const r = await run("mission_schedule_delete", { id: "no-such-mission" });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/mission_schedule_list/);
  });

  it("does not guess between two missions with the same name", async () => {
    cron.create("Reminder", "1h", "x");
    cron.create("reminder", "2h", "y");
    expect((await run("mission_schedule_delete", { id: "Reminder" })).isError).toBe(true);
    expect(cron.list()).toHaveLength(2);
  });

  it("toggle and update find a mission by name the same way", async () => {
    const job = cron.create("Wash Car Reminder", "30 14 * * *", "send it");
    expect((await run("mission_schedule_toggle", { id: "Wash Car Reminder" })).content).toMatch(/disabled/);
    expect(cron.get(job.id)?.enabled).toBe(false);
    expect((await run("mission_schedule_update", { id: "Wash Car Reminder", schedule: "0 9 * * *" })).isError).toBeFalsy();
    expect(cron.get(job.id)?.schedule).toBe("0 9 * * *");
    expect((await run("mission_schedule_toggle", { id: "nope" })).isError).toBe(true);
  });
});

describe("mission ids", () => {
  it("missions made in the same millisecond keep their own ids", () => {
    const now = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const a = cron.create("first", "1h", "x");
      const b = cron.create("second", "1h", "y");
      expect(a.id).not.toBe(b.id);
      expect(cron.list().map((j) => j.name).sort()).toEqual(["first", "second"]);
    } finally {
      spy.mockRestore();
    }
  });
});
