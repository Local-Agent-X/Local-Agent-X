/**
 * A mission's tool limit: the only tools its runs may use. The agent may set
 * one or shorten one; widening or removing it is the user's. The mission tools
 * and the cron route both go through agentMissionRefusal for that.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CronService } from "./cron-service.js";
import { createCronTools } from "./tools.js";
import { agentMissionRefusal } from "./job-authority.js";
import { MAX_JOB_TOOLS, limitJobTools, parseAllowedTools, unknownLimitTools } from "./job-tool-limit.js";
import type { ToolResult } from "../types.js";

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

describe("parsing a limit", () => {
  it("keeps each name once, trimmed, in the order given", () => {
    expect(parseAllowedTools([" email_read", "notify_user", "email_read"])).toEqual({ tools: ["email_read", "notify_user"] });
  });
  it("reads null and an empty list as removing the limit", () => {
    expect(parseAllowedTools(null)).toEqual({ clear: true });
    expect(parseAllowedTools([])).toEqual({ clear: true });
  });
  it("refuses what is not a list of tool names", () => {
    for (const bad of ["read", 3, {}, [""], ["a b"], [7], ["../x"]]) expect(parseAllowedTools(bad)).toHaveProperty("error");
    expect(parseAllowedTools(Array.from({ length: MAX_JOB_TOOLS + 1 }, (_, i) => `t${i}`))).toHaveProperty("error");
  });
});

describe("the tools a limited run is offered", () => {
  const tools = ["read", "write", "bash", "email_read"].map((name) => ({ name }));
  it("is every tool without a limit and only the named ones with one", () => {
    expect(limitJobTools(tools, undefined)).toBe(tools);
    expect(limitJobTools(tools, ["email_read", "read"]).map((t) => t.name)).toEqual(["read", "email_read"]);
  });
  it("names the limit's tools that are not offered here", () => {
    expect(unknownLimitTools(tools, ["read", "emial_read"])).toEqual(["emial_read"]);
  });
});

describe("who may change a limit", () => {
  it("lets the agent give a new or unlimited mission any limit", () => {
    expect(agentMissionRefusal({ allowedTools: ["read"] }, null)).toBeNull();
    expect(agentMissionRefusal({ allowedTools: ["read"] }, cron.create("n", "1h", "p"))).toBeNull();
  });
  it("lets the agent shorten a limit, never add to it or remove it", () => {
    const job = cron.create("n", "1h", "p", false, { allowedTools: ["read", "email_read"] });
    expect(agentMissionRefusal({ allowedTools: ["read"] }, job)).toBeNull();
    expect(agentMissionRefusal({ allowedTools: ["read", "write"] }, job)).toMatch(/Only the user can add tools .*write/);
    expect(agentMissionRefusal({ allowedTools: null }, job)).toMatch(/Only the user can remove/);
    expect(agentMissionRefusal({ allowedTools: [] }, job)).toMatch(/Only the user can remove/);
  });
});

describe("the mission tools carry the limit", () => {
  it("creates a limited mission and says so", async () => {
    const r = await run("mission_schedule_create", { name: "File mail", schedule: "1h", prompt: "file the mail", allowed_tools: ["email_read", "email_move"] });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("its runs may use only: email_read, email_move");
    expect(cron.list()[0].allowedTools).toEqual(["email_read", "email_move"]);
  });

  it("keeps the limit when the mission is re-created by name without one, and refuses a wider one", async () => {
    cron.create("File mail", "1h", "file the mail", false, { allowedTools: ["email_read"] });
    await run("mission_schedule_create", { name: "File mail", schedule: "2h", prompt: "file the mail" });
    expect(cron.list()[0]).toMatchObject({ schedule: "2h", allowedTools: ["email_read"] });
    const wider = await run("mission_schedule_create", { name: "File mail", schedule: "2h", prompt: "p", allowed_tools: ["email_read", "write"] });
    expect(wider.isError).toBe(true);
    expect(cron.list()[0].allowedTools).toEqual(["email_read"]);
  });

  it("shortens a limit on update, and refuses to widen or remove it", async () => {
    const job = cron.create("n", "1h", "p", false, { allowedTools: ["read", "email_read"] });
    expect((await run("mission_schedule_update", { id: job.id, allowed_tools: ["read"] })).isError).toBeFalsy();
    expect(cron.get(job.id)?.allowedTools).toEqual(["read"]);
    expect((await run("mission_schedule_update", { id: job.id, allowed_tools: ["read", "bash"] })).isError).toBe(true);
    expect((await run("mission_schedule_update", { id: job.id, allowed_tools: [] })).isError).toBe(true);
    expect(cron.get(job.id)?.allowedTools).toEqual(["read"]);
  });
});
