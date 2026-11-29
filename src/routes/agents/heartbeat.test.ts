// A project teammate's heartbeat follows its roster entry: hiring with a
// schedule makes the mission, editing the roster reschedules or removes it,
// and firing removes it. Firing used to leave it running forever.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { ServerContext } from "../../server-context.js";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-heartbeat-routes-"));

const { AgentTemplateStore, ProjectStore } = await import("../../agent-store/index.js");
const { ProjectRosterStore } = await import("../../project-rosters.js");
const { CronService } = await import("../../cron/cron-service.js");
const { heartbeatMission } = await import("../../cron/agent-jobs.js");
const { handleAgentRoutes } = await import("./handlers.js");

type Args = Parameters<typeof handleAgentRoutes>;

const cron = new CronService(mkdtempSync(join(tmpdir(), "lax-heartbeat-routes-cron-")));
cron.updateSettings({ enabled: false });
const templates = AgentTemplateStore.getInstance();
const projects = ProjectStore.getInstance();
const created: string[] = [];

async function call(method: string, path: string, body: Record<string, unknown>) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as Readable & { headers: Record<string, string> };
  req.headers = {};
  const res = { status: 0, body: "", writeHead(status: number) { res.status = status; return res; }, end(chunk?: string) { if (chunk) res.body = chunk; return res; } };
  const ctx = { agentTemplateStore: templates, projectStore: projects, cronService: cron, broadcastAll: () => {} } as unknown as ServerContext;
  await handleAgentRoutes(method, new URL(`http://127.0.0.1${path}`), req as unknown as Args[2], res as unknown as Args[3], ctx, "operator");
  return res.status;
}

function project(): string {
  const p = projects.create({ name: `hb-${Math.random().toString(36).slice(2, 8)}`, description: "", agentIds: [] });
  created.push(p.id);
  return p.id;
}

afterEach(async () => {
  for (const job of cron.list()) await cron.delete(job.id);
  for (const id of created.splice(0)) {
    for (const entry of ProjectRosterStore.getInstance().listByProject(id)) ProjectRosterStore.getInstance().remove(id, entry.agentId);
    projects.delete(id);
  }
});

describe("a teammate's heartbeat follows the roster", () => {
  it("hiring with a schedule makes one mission that runs as the teammate", async () => {
    const p = project();
    expect(await call("POST", "/api/agents/templates/builtin-ceo/hire", { projectId: p, heartbeatSchedule: "1h" })).toBe(200);
    const mission = heartbeatMission(cron, p, "builtin-ceo")!;
    expect(mission).toMatchObject({ schedule: "1h", enabled: true, agent: { agentId: "builtin-ceo", projectId: p } });
    expect(mission.prompt).toContain("scheduled check-in");
    expect(mission.prompt).toContain("MANAGER procedure");
    // The teammate's own prompt is no longer pasted into the task: its run carries it.
    expect(mission.prompt).not.toContain(templates.get("builtin-ceo")!.systemPrompt.slice(0, 60));
  });

  it("hiring with no schedule makes none", async () => {
    const p = project();
    await call("POST", "/api/agents/templates/builtin-researcher/hire", { projectId: p });
    expect(cron.list()).toEqual([]);
  });

  it("a roster edit reschedules it, and switching it off removes it", async () => {
    const p = project();
    await call("POST", "/api/agents/templates/builtin-ceo/hire", { projectId: p, heartbeatSchedule: "1h" });
    const id = heartbeatMission(cron, p, "builtin-ceo")!.id;
    expect(await call("PATCH", `/api/projects/${p}/rosters/builtin-ceo`, { heartbeatSchedule: "30m" })).toBe(200);
    expect(heartbeatMission(cron, p, "builtin-ceo")).toMatchObject({ id, schedule: "30m" });
    await call("PATCH", `/api/projects/${p}/rosters/builtin-ceo`, { heartbeatEnabled: false });
    expect(heartbeatMission(cron, p, "builtin-ceo")).toBeUndefined();
  });

  it("firing removes it", async () => {
    const p = project();
    await call("POST", "/api/agents/templates/builtin-ceo/hire", { projectId: p, heartbeatSchedule: "1h" });
    expect(cron.list()).toHaveLength(1);
    expect(await call("POST", "/api/agents/templates/builtin-ceo/fire", { projectId: p })).toBe(200);
    expect(cron.list()).toEqual([]);
  });
});
