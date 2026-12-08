import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CronService } from "./cron-service.js";
import { createCronTools } from "./tools.js";
import { agentMissionRefusal } from "./job-authority.js";
import { allowedToolsRefusal, jobToolLimit, limitJobTools, parseAllowedTools } from "./job-tool-limit.js";
import type { ToolResult } from "../types.js";

// A mission's tool limit (CronJob.allowedTools). A prompt line ("do not write
// any file") did not stop a nightly mail job from rewriting the user's rules
// file on 2026-12-08; the limit is held by the app instead.

describe("jobToolLimit / limitJobTools", () => {
  const tools = ["read", "write", "email_read", "email_move", "notify_user"].map((name) => ({ name }));

  it("a job without a limit is offered every tool", () => {
    expect(jobToolLimit({})).toBeUndefined();
    expect(jobToolLimit({ allowedTools: [] })).toBeUndefined();
    expect(jobToolLimit({ allowedTools: ["  ", ""] })).toBeUndefined();
    expect(limitJobTools(tools, undefined).map((t) => t.name)).toEqual(tools.map((t) => t.name));
  });

  it("a job with a limit is offered only those tools, by exact name", () => {
    const job = { allowedTools: ["read", "email_read", " email_move ", "Write"] };
    expect(limitJobTools(tools, job).map((t) => t.name)).toEqual(["read", "email_read", "email_move"]);
  });
});

describe("parseAllowedTools", () => {
  it("trims, drops blanks and repeats; an empty list means no limit", () => {
    expect(parseAllowedTools([" read", "read", "", "email_move"])).toEqual({ tools: ["read", "email_move"] });
    expect(parseAllowedTools([])).toEqual({ tools: undefined });
    expect(parseAllowedTools(undefined)).toEqual({ tools: undefined });
  });

  it("refuses anything but a list of names", () => {
    expect(parseAllowedTools("read")).toHaveProperty("error");
    expect(parseAllowedTools(["read", 3])).toHaveProperty("error");
  });
});

describe("only the user widens a tool limit", () => {
  const job = { name: "Nightly mail", allowedTools: ["read", "email_read", "email_move"] };

  it("an agent may set a first limit, or shorten one", () => {
    expect(allowedToolsRefusal(["read"], { name: "No limit yet" })).toBeNull();
    expect(allowedToolsRefusal(["read", "email_read"], job)).toBeNull();
    expect(agentMissionRefusal({ allowedTools: ["read"] }, job as never)).toBeNull();
  });

  it("an agent may not add a tool or clear the limit", () => {
    expect(allowedToolsRefusal(["read", "write"], job)).toMatch(/Only the user can add write/);
    expect(allowedToolsRefusal([], job)).toMatch(/Only the user can remove that limit/);
    expect(agentMissionRefusal({ allowedTools: ["read", "write"] }, job as never)).toMatch(/add write/);
    expect(agentMissionRefusal({ allowedTools: [] }, job as never)).toMatch(/remove that limit/);
  });
});

describe("the mission tools carry the limit", () => {
  let dataDir = "";
  let cron: CronService;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "cron-tool-limit-"));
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

  it("create sets a limit; update shortens it, and refuses widening or clearing it", async () => {
    const made = await run("mission_schedule_create", {
      name: "Nightly mail", schedule: "0 4 * * *", prompt: "file the mail",
      allowed_tools: ["read", "email_read", "email_move", "notify_user"],
    });
    expect(made.isError).toBeFalsy();
    const job = cron.list().find((j) => j.name === "Nightly mail")!;
    expect(job.allowedTools).toEqual(["read", "email_read", "email_move", "notify_user"]);

    expect((await run("mission_schedule_update", { id: job.id, allowed_tools: ["read", "email_read"] })).isError).toBeFalsy();
    expect(cron.get(job.id)!.allowedTools).toEqual(["read", "email_read"]);

    const widened = await run("mission_schedule_update", { id: job.id, allowed_tools: ["read", "email_read", "write"] });
    expect(widened.content).toMatch(/Only the user can add write/);
    const cleared = await run("mission_schedule_update", { id: job.id, allowed_tools: [] });
    expect(cleared.content).toMatch(/Only the user can remove that limit/);
    expect(cron.get(job.id)!.allowedTools).toEqual(["read", "email_read"]);
  });

  it("re-creating a limited mission by name cannot widen its limit", async () => {
    cron.create("Nightly mail", "0 4 * * *", "file the mail", undefined, { allowedTools: ["read"] });
    const again = await run("mission_schedule_create", {
      name: "Nightly mail", schedule: "0 4 * * *", prompt: "file the mail", allowed_tools: ["read", "write"],
    });
    expect(again.content).toMatch(/Only the user can add write/);
    expect(cron.list().find((j) => j.name === "Nightly mail")!.allowedTools).toEqual(["read"]);
  });
});
