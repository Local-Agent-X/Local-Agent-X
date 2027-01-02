/**
 * The personal-agent routes: only the user creates or changes one, every write
 * tells the open tabs, and a new agent gets its standing chat.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Role } from "../../rbac.js";
import type { ServerContext } from "../../server-context.js";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-personal-agent-routes-"));

const { AgentTemplateStore } = await import("../../agent-store/index.js");
const { boundAgentOf } = await import("../../session/agent-binding.js");
const { IntegrationRegistry, setActiveIntegrationRegistry } = await import("../../integrations/index.js");
const { CronService } = await import("../../cron/cron-service.js");
const { agentJobMissions } = await import("../../cron/agent-jobs.js");
const { registerAgentRunDriver, _resetAgentRunDriverForTest } = await import("../../agents/runtime.js");
const { handlePersonalAgentRoutes } = await import("./personal.js");
const { PERSONAL_AGENTS_CHANGED_FRAME } = await import("../../agents/personal-agent-save.js");
const { handleAgentRoutes } = await import("./handlers.js");

type Args = Parameters<typeof handlePersonalAgentRoutes>;
interface AgentBody { id: string; name: string; version: string; chatId: string | null; jobs: Array<{ id: string; name: string; purpose: string }> }

const store = AgentTemplateStore.getInstance();
const cron = new CronService(mkdtempSync(join(tmpdir(), "lax-personal-agent-routes-cron-")));
cron.updateSettings({ enabled: false });
const broadcastAll = vi.fn();
/** The user's existing chats, as the session store holds them. */
const savedChats = new Set<string>(["chat-mya-history", "chat-another"]);
const saveSession = vi.fn(async (_session: { id: string; title: string }) => {});

async function call(method: string, path: string, body: Record<string, unknown> | undefined, role: Role, handler = handlePersonalAgentRoutes) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as Readable & { headers: Record<string, string> };
  req.headers = {};
  const res = {
    status: 0,
    body: "",
    writeHead(status: number) { res.status = status; return res; },
    end(chunk?: string) { if (chunk) res.body = chunk; return res; },
  };
  const ctx = { agentTemplateStore: store, broadcastAll, saveSession, cronService: cron, sessionStore: { load: (id: string) => (savedChats.has(id) ? { id } : null) } } as unknown as ServerContext;
  const handled = await handler(method, new URL(`http://127.0.0.1${path}`), req as unknown as Args[2], res as unknown as Args[3], ctx, role);
  return { handled, status: res.status, body: (res.body ? JSON.parse(res.body) : {}) as { error?: string; agent?: AgentBody; agents?: AgentBody[] } };
}

beforeEach(() => {
  broadcastAll.mockClear();
  saveSession.mockClear();
});

afterEach(() => {
  for (const template of store.list()) if (template.personal) store.delete(template.id);
});

describe("POST /api/personal-agents", () => {
  it("creates the agent, saves its standing chat, and tells the tabs", async () => {
    const r = await call("POST", "/api/personal-agents", { name: "Steve", job: "Manage my email and my travel." }, "operator");
    expect(r.status).toBe(200);
    const agent = r.body.agent!;
    expect(agent.name).toBe("Steve");
    expect(agent.chatId).toMatch(/^chat-[a-f0-9]{16}$/);
    expect(boundAgentOf(agent.chatId!)).toBe(agent.id);
    expect(saveSession).toHaveBeenCalledWith(expect.objectContaining({ id: agent.chatId, title: "Steve", messages: [] }));
    expect(broadcastAll).toHaveBeenCalledWith(PERSONAL_AGENTS_CHANGED_FRAME);
    expect(broadcastAll).toHaveBeenCalledWith(expect.objectContaining({ type: "chat_list_changed" }));
  });

  it("is the user's alone: an agent's call creates nothing and tells no one", async () => {
    const r = await call("POST", "/api/personal-agents", { name: "Mallory", job: "Anything." }, "agent");
    expect(r.status).toBe(403);
    expect(r.body.error).toMatch(/Only the user/);
    expect(store.findByName("Mallory")).toBeNull();
    expect(saveSession).not.toHaveBeenCalled();
    expect(broadcastAll).not.toHaveBeenCalled();
  });

  it("answers what is wrong with a bad request, and saves no chat for it", async () => {
    expect((await call("POST", "/api/personal-agents", { name: "", job: "x" }, "operator")).status).toBe(400);
    await call("POST", "/api/personal-agents", { name: "Dotty", job: "Run my social accounts." }, "operator");
    saveSession.mockClear();
    broadcastAll.mockClear();
    const again = await call("POST", "/api/personal-agents", { name: "Dotty", job: "x" }, "operator");
    expect(again.status).toBe(409);
    expect(saveSession).not.toHaveBeenCalled();
    expect(broadcastAll).not.toHaveBeenCalled();
  });
});

describe("an agent's tools, by capability", () => {
  type Caps = { capabilities: Array<{ id: string; base: boolean; sensitive: boolean; tools: Array<{ name: string }> }> };
  const toolsOf = (r: { body: unknown }) => (r.body as { agent: { tools: string[] } }).agent.tools;

  it("lists what an agent can be given, the starting kit marked, a shell marked sensitive", async () => {
    const r = await call("GET", "/api/personal-agents/capabilities", undefined, "operator");
    const caps = (r.body as unknown as Caps).capabilities;
    expect(caps.find((c) => c.id === "web")).toMatchObject({ base: true });
    expect(caps.find((c) => c.id === "shell")).toMatchObject({ sensitive: true });
    expect(caps.find((c) => c.id === "office")!.tools.map((t) => t.name)).toContain("spreadsheet");
  });

  it("a new agent holds its starting kit and the capabilities the user ticked; an unknown one is refused", async () => {
    const plain = await call("POST", "/api/personal-agents", { name: "Plain", job: "Answer questions." }, "operator");
    expect(toolsOf(plain)).toEqual(expect.arrayContaining(["web_search", "memory_search", "tool_search"]));
    expect(toolsOf(plain)).not.toContain("spreadsheet");
    const invo = await call("POST", "/api/personal-agents", { name: "Invo", job: "Enter invoices.", capabilities: ["office", "files-read"] }, "operator");
    expect(toolsOf(invo)).toEqual(expect.arrayContaining(["web_search", "spreadsheet", "read"]));
    const bad = await call("POST", "/api/personal-agents", { name: "Bad", job: "x", capabilities: ["secrets"] }, "operator");
    expect(bad.status).toBe(400);
    expect(store.findByName("Bad")).toBeNull();
  });

  it("the settings save a tool list of grantable tools only, and the starting kit stays", async () => {
    const { body } = await call("POST", "/api/personal-agents", { name: "Steve", job: "Manage my email." }, "operator");
    const id = body.agent!.id;
    const ok = await call("PATCH", `/api/personal-agents/${id}`, { tools: ["spreadsheet"] }, "operator");
    expect(ok.status).toBe(200);
    expect(toolsOf(ok)).toEqual(expect.arrayContaining(["spreadsheet", "web_search", "tool_search"]));
    const refused = await call("PATCH", `/api/personal-agents/${id}`, { tools: ["spreadsheet", "request_secret"] }, "operator");
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain("request_secret");
    expect(store.get(id)!.allowedTools).toContain("spreadsheet");
    expect(store.get(id)!.allowedTools).not.toContain("request_secret");
  });

  it("the settings save the sites it may learn from, each as its site, and refuse what is not one", async () => {
    const { body } = await call("POST", "/api/personal-agents", { name: "Invo", job: "Enter invoices." }, "operator");
    const id = body.agent!.id;
    const ok = await call("PATCH", `/api/personal-agents/${id}`, { trustedSites: ["https://cloud.thrivemetrics.com/x"] }, "operator");
    expect((ok.body as unknown as { agent: { trustedSites: string[] } }).agent.trustedSites).toEqual(["thrivemetrics.com"]);
    expect((await call("PATCH", `/api/personal-agents/${id}`, { trustedSites: ["email_read"] }, "operator")).status).toBe(400);
    expect((await call("PATCH", `/api/personal-agents/${id}`, { trustedSites: ["evil.example"] }, "agent")).status).toBe(403);
    expect(store.get(id)!.personal!.trustedSites).toEqual(["thrivemetrics.com"]);
  });

  it("an agent keeps its own notes without asking until the user turns that off, and only the user does", async () => {
    const { body } = await call("POST", "/api/personal-agents", { name: "Rita", job: "Run experiments." }, "operator");
    const id = body.agent!.id;
    expect((body.agent as unknown as { notesAskFirst?: true }).notesAskFirst).toBeUndefined();
    const off = await call("PATCH", `/api/personal-agents/${id}`, { notesAskFirst: true }, "operator");
    expect((off.body as unknown as { agent: { notesAskFirst?: true } }).agent.notesAskFirst).toBe(true);
    expect(store.get(id)!.personal!.notesAskFirst).toBe(true);
    expect((await call("PATCH", `/api/personal-agents/${id}`, { notesAskFirst: "yes" }, "operator")).status).toBe(400);
    expect((await call("PATCH", `/api/personal-agents/${id}`, { notesAskFirst: false }, "agent")).status).toBe(403);
    await call("PATCH", `/api/personal-agents/${id}`, { notesAskFirst: false }, "operator");
    expect(store.get(id)!.personal!.notesAskFirst).toBeUndefined();
  });

  it("only the user asks for a suggestion, and only for a described job", async () => {
    expect((await call("POST", "/api/personal-agents/suggest-capabilities", { description: "Enter invoices." }, "agent")).status).toBe(403);
    expect((await call("POST", "/api/personal-agents/suggest-capabilities", { description: " " }, "operator")).status).toBe(400);
  });
});

describe("GET, PATCH and DELETE", () => {
  it("lists personal agents only, and anyone may read the list", async () => {
    await call("POST", "/api/personal-agents", { name: "Steve", job: "Manage my email." }, "operator");
    const r = await call("GET", "/api/personal-agents", undefined, "agent");
    expect(r.status).toBe(200);
    expect(r.body.agents!.map((a) => a.name)).toEqual(["Steve"]);
  });

  it("reads one agent as the list shows it, for the phone's agent page; an unknown id is a 404", async () => {
    const { body } = await call("POST", "/api/personal-agents", { name: "Steve", job: "Manage my email." }, "operator");
    const id = body.agent!.id;
    const r = await call("GET", `/api/personal-agents/${id}`, undefined, "operator");
    expect(r.status).toBe(200);
    expect(r.body.agent).toMatchObject({ id, name: "Steve", working: false });
    expect((await call("GET", "/api/personal-agents/tpl-nope", undefined, "operator")).status).toBe(404);
    expect((await call("GET", "/api/personal-agents/builtin-researcher", undefined, "operator")).status).toBe(404);
  });

  it("changes an agent and tells the tabs; an agent's call changes nothing", async () => {
    const { body } = await call("POST", "/api/personal-agents", { name: "Steve", job: "Manage my email." }, "operator");
    const id = body.agent!.id;
    broadcastAll.mockClear();
    const refused = await call("PATCH", `/api/personal-agents/${id}`, { name: "Hacked" }, "agent");
    expect(refused.status).toBe(403);
    expect(store.get(id)?.name).toBe("Steve");
    expect(broadcastAll).not.toHaveBeenCalled();
    const ok = await call("PATCH", `/api/personal-agents/${id}`, { jobs: [{ name: "Email", purpose: "Manage my email." }, { name: "Travel", purpose: "Book my trips." }] }, "operator");
    expect(ok.status).toBe(200);
    expect(ok.body.agent!.jobs.map((j) => j.name)).toEqual(["Email", "Travel"]);
    expect(broadcastAll).toHaveBeenCalledWith(PERSONAL_AGENTS_CHANGED_FRAME);
  });

  it("deletes an agent, frees its chat, and tells the tabs; an unknown one is a 404", async () => {
    const { body } = await call("POST", "/api/personal-agents", { name: "Steve", job: "Manage my email." }, "operator");
    const { id, chatId } = body.agent!;
    broadcastAll.mockClear();
    expect((await call("DELETE", `/api/personal-agents/${id}`, undefined, "agent")).status).toBe(403);
    expect(store.get(id)).not.toBeNull();
    const ok = await call("DELETE", `/api/personal-agents/${id}`, undefined, "operator");
    expect(ok.status).toBe(200);
    expect(store.get(id)).toBeNull();
    expect(boundAgentOf(chatId!)).toBeUndefined();
    expect(broadcastAll).toHaveBeenCalledWith(PERSONAL_AGENTS_CHANGED_FRAME);
    expect((await call("DELETE", `/api/personal-agents/${id}`, undefined, "operator")).status).toBe(404);
    expect((await call("PATCH", "/api/personal-agents/builtin-researcher", { name: "X" }, "operator")).status).toBe(404);
  });

  it("is reached through the agents router, and leaves other paths to the other handlers", async () => {
    const viaRouter = await call("GET", "/api/personal-agents", undefined, "operator", handleAgentRoutes);
    expect(viaRouter.handled).toBe(true);
    expect((await call("GET", "/api/personal-agents-other", undefined, "operator")).handled).toBe(false);
  });
});

// The phone resends whole blocks: a change built on an old read would undo what
// was saved since, so it names the version it read and a stale one is refused.
describe("a change that names the version it was built on", () => {
  const read = async (id: string) => (await call("GET", `/api/personal-agents/${id}`, undefined, "operator")).body.agent!;
  const patch = (id: string, body: Record<string, unknown>) => call("PATCH", `/api/personal-agents/${id}`, body, "operator");
  const make = async (name = "Steve") => (await call("POST", "/api/personal-agents", { name, job: "Manage my email." }, "operator")).body.agent!;
  const mail = { name: "Email", purpose: "Manage my email.", schedule: "0 8 * * *" };

  it("a new agent has a version, and the read, the list and the answer to a change agree on it", async () => {
    const made = await make();
    expect(made.version).toMatch(/^\d+$/);
    expect((await read(made.id)).version).toBe(made.version);
    const changed = await patch(made.id, { name: "Steven" });
    expect((await read(made.id)).version).toBe(changed.body.agent!.version);
    expect((await call("GET", "/api/personal-agents", undefined, "operator")).body.agents![0].version).toBe(changed.body.agent!.version);
  });

  it("applies on the current version, answers the new one, and stores no baseVersion", async () => {
    const { id, version } = await make();
    const ok = await patch(id, { name: "Steven", baseVersion: version });
    expect(ok.status).toBe(200);
    expect(ok.body.agent!.name).toBe("Steven");
    expect(ok.body.agent!.version).not.toBe(version);
    expect(JSON.stringify(store.get(id))).not.toContain("baseVersion");
    expect((await patch(id, { name: "Stevie", baseVersion: ok.body.agent!.version })).status).toBe(200);
  });

  it("refuses a stale one with the agent as it is, and changes neither the agent nor its missions, and tells no one", async () => {
    const { id, version } = await make();
    // The change that timed out on the phone, landing late.
    expect((await patch(id, { jobs: [mail], baseVersion: version })).status).toBe(200);
    const stored = structuredClone(store.get(id));
    const missions = structuredClone(agentJobMissions(cron, id));
    expect(missions).toHaveLength(1);
    broadcastAll.mockClear();
    const stale = await patch(id, { name: "Hal", jobs: [{ ...mail, schedule: "0 9 * * *" }, { name: "Travel", purpose: "Book trips." }], baseVersion: version });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatch(/changed since/);
    const { working: _working, ...current } = await read(id) as AgentBody & { working: boolean };
    expect(stale.body.agent).toEqual(current);
    expect(store.get(id)).toEqual(stored);
    expect(agentJobMissions(cron, id)).toEqual(missions);
    expect(broadcastAll).not.toHaveBeenCalled();
    // Built again on what the refusal carried, it goes through.
    expect((await patch(id, { name: "Hal", baseVersion: stale.body.agent!.version })).status).toBe(200);
  });

  it("two changes in one millisecond do not share a version", async () => {
    const { id, version } = await make();
    const now = vi.spyOn(Date, "now").mockReturnValue(Number(version));
    try {
      const first = (await patch(id, { name: "Steven", baseVersion: version })).body.agent!.version;
      expect(first).not.toBe(version);
      expect((await patch(id, { name: "Hal", baseVersion: version })).status).toBe(409);
      const second = (await patch(id, { name: "Stevie", baseVersion: first })).body.agent!.version;
      expect(new Set([version, first, second]).size).toBe(3);
    } finally {
      now.mockRestore();
    }
  });

  it("without one it applies as before, whatever was saved in between", async () => {
    const { id } = await make();
    await patch(id, { name: "Steven" });
    const ok = await patch(id, { jobs: [mail] });
    expect(ok.status).toBe(200);
    expect(ok.body.agent!.jobs.map((j) => j.name)).toEqual(["Email"]);
  });

  it("a name taken is a 409 with no agent, and a version that is not one is a 400 that changes nothing", async () => {
    const { id, version } = await make();
    await make("Dotty");
    const taken = await patch(id, { name: "Dotty", baseVersion: version });
    expect(taken.status).toBe(409);
    expect("agent" in taken.body).toBe(false);
    for (const baseVersion of [Number(version), "", null]) {
      expect((await patch(id, { name: "Hal", baseVersion })).status, String(baseVersion)).toBe(400);
    }
    expect((await read(id)).version).toBe(version);
    expect((await patch("tpl-nope", { name: "Hal", baseVersion: version })).status).toBe(404);
  });

  it("a change through the generic template route makes the version read before it stale", async () => {
    const { id, version } = await make();
    expect((await call("PUT", `/api/agents/templates/${id}`, { systemPrompt: "Be brief.", updatedAt: Number(version) }, "operator", handleAgentRoutes)).status).toBe(200);
    expect(store.get(id)!.systemPrompt).toBe("Be brief.");
    expect((await patch(id, { name: "Hal", baseVersion: version })).status).toBe(409);
  });
});

describe("a job on a schedule", () => {
  const scheduled = (extra: Record<string, unknown> = {}) => ({ jobs: [{ name: "Email", purpose: "Manage my email.", schedule: "0 8 * * *", ...extra }] });

  it("becomes a mission that runs as the agent, follows a pause, and goes when the schedule or the agent does", async () => {
    const { body } = await call("POST", "/api/personal-agents", { name: "Steve", job: "Manage my email." }, "operator");
    const id = body.agent!.id;
    expect(agentJobMissions(cron, id)).toEqual([]);
    const saved = await call("PATCH", `/api/personal-agents/${id}`, scheduled(), "operator");
    const jobId = saved.body.agent!.jobs[0].id;
    expect(agentJobMissions(cron, id)).toMatchObject([{ name: "Steve · Email", schedule: "0 8 * * *", enabled: true, agent: { agentId: id, jobId } }]);
    await call("PATCH", `/api/personal-agents/${id}`, scheduled({ id: jobId, paused: true }), "operator");
    expect(agentJobMissions(cron, id)).toMatchObject([{ enabled: false, agent: { jobId } }]);
    await call("PATCH", `/api/personal-agents/${id}`, { jobs: [{ id: jobId, name: "Email", purpose: "Manage my email." }] }, "operator");
    expect(agentJobMissions(cron, id)).toEqual([]);
    await call("PATCH", `/api/personal-agents/${id}`, scheduled({ id: jobId }), "operator");
    expect(agentJobMissions(cron, id)).toHaveLength(1);
    await call("DELETE", `/api/personal-agents/${id}`, undefined, "operator");
    expect(agentJobMissions(cron, id)).toEqual([]);
  });

  it("refuses a schedule the scheduler cannot read, and changes neither the agent nor its missions", async () => {
    const { body } = await call("POST", "/api/personal-agents", { name: "Steve", job: "Manage my email." }, "operator");
    const id = body.agent!.id;
    const bad = await call("PATCH", `/api/personal-agents/${id}`, { name: "Renamed", jobs: [{ name: "Email", purpose: "Manage my email.", schedule: "every other tuesday" }] }, "operator");
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/is not a schedule/);
    expect(store.get(id)!.name).toBe("Steve");
    expect(agentJobMissions(cron, id)).toEqual([]);
  });

  it("can be run now by the user, and by no agent", async () => {
    const started: string[] = [];
    registerAgentRunDriver(async (req) => { started.push(req.task); return { result: "done", success: true }; });
    try {
      const { body } = await call("POST", "/api/personal-agents", { name: "Steve", job: "Manage my email." }, "operator");
      const { id, jobs } = body.agent!;
      expect((await call("POST", `/api/personal-agents/${id}/jobs/${jobs[0].id}/run`, {}, "agent")).status).toBe(403);
      // Like a mission: any sign-in but the owner's is turned away, not only the agent's.
      for (const role of ["user", "readonly"] as const) {
        expect((await call("POST", `/api/personal-agents/${id}/jobs/${jobs[0].id}/run`, {}, role)).status, role).toBe(403);
        expect((await call("PATCH", `/api/personal-agents/${id}`, { name: "Renamed" }, role)).status, role).toBe(403);
      }
      expect(started).toEqual([]);
      const ran = await call("POST", `/api/personal-agents/${id}/jobs/${jobs[0].id}/run`, {}, "operator");
      expect(ran.status).toBe(200);
      expect((ran.body as unknown as { runId: string }).runId).toBeTruthy();
      expect(started).toHaveLength(1);
      expect((await call("POST", `/api/personal-agents/${id}/jobs/job-deadbeef/run`, {}, "operator")).status).toBe(404);
    } finally {
      _resetAgentRunDriverForTest();
    }
  });
});

describe("an agent's activity", () => {
  it("is the user's to read: the timeline, one entry of it, and nothing for an agent's call", async () => {
    const { body } = await call("POST", "/api/personal-agents", { name: "Steve", job: "Manage my email." }, "operator");
    const id = body.agent!.id;
    const list = await call("GET", `/api/personal-agents/${id}/activity`, undefined, "operator");
    expect(list.status).toBe(200);
    expect((list.body as unknown as { activity: unknown[] }).activity).toEqual([]);
    expect((await call("GET", `/api/personal-agents/${id}/activity/run:nothing`, undefined, "operator")).status).toBe(404);
    expect((await call("GET", `/api/personal-agents/${id}/activity`, undefined, "agent")).status).toBe(403);
    expect((await call("GET", `/api/personal-agents/${id}/activity/run:nothing`, undefined, "agent")).status).toBe(403);
  });
});

describe("connector switches", () => {
  it("lists what is connected to LAX, with nothing that could act: no secrets, no hosts", async () => {
    const registry = new IntegrationRegistry(process.env.LAX_DATA_DIR!, { has: () => true });
    registry.markInstalled("github", true);
    setActiveIntegrationRegistry(registry);
    try {
      const r = await call("GET", "/api/personal-agents/connectors", undefined, "operator");
      expect(r.status).toBe(200);
      const github = (r.body as unknown as { connectors: Array<Record<string, unknown>> }).connectors.find((c) => c.id === "integration:github")!;
      // `tools` are the names of its actions, for the per-action switches: no secret, no host.
      expect(Object.keys(github).sort()).toEqual(["description", "icon", "id", "kind", "name", "tools"]);
    } finally {
      setActiveIntegrationRegistry(null);
    }
  });

  it("are the user's to flip: an agent's call changes nothing, and a switch for something not connected is refused", async () => {
    const registry = new IntegrationRegistry(process.env.LAX_DATA_DIR!, { has: () => true });
    registry.markInstalled("email", true);
    setActiveIntegrationRegistry(registry);
    try {
      const { body } = await call("POST", "/api/personal-agents", { name: "Steve", job: "Manage my email." }, "operator");
      const id = body.agent!.id;
      expect((await call("PATCH", `/api/personal-agents/${id}`, { connectors: ["integration:email"] }, "agent")).status).toBe(403);
      expect(store.get(id)!.personal!.connectors).toBeUndefined();
      const unknown = await call("PATCH", `/api/personal-agents/${id}`, { connectors: ["integration:notion"] }, "operator");
      expect(unknown.status).toBe(400);
      expect(unknown.body.error).toMatch(/not connected to LAX/);
      broadcastAll.mockClear();
      const ok = await call("PATCH", `/api/personal-agents/${id}`, { connectors: ["integration:email"] }, "operator");
      expect(ok.status).toBe(200);
      expect(store.get(id)!.personal!.connectors).toEqual(["integration:email"]);
      expect(broadcastAll).toHaveBeenCalledWith(PERSONAL_AGENTS_CHANGED_FRAME);
      // A save that does not mention connectors leaves the switches as they are.
      await call("PATCH", `/api/personal-agents/${id}`, { name: "Steven" }, "operator");
      expect(store.get(id)!.personal!.connectors).toEqual(["integration:email"]);
    } finally {
      setActiveIntegrationRegistry(null);
    }
  });
});

describe("the generic template route", () => {
  it("lists the role templates without the personal agents", async () => {
    const { body } = await call("POST", "/api/personal-agents", { name: "Steve", job: "Manage my email." }, "operator");
    const res = await call("GET", "/api/agents/templates", undefined, "operator", handleAgentRoutes);
    const ids = (res.body as unknown as Array<{ id: string }>).map((t) => t.id);
    expect(ids).toContain("builtin-researcher");
    expect(ids).not.toContain(body.agent!.id);
  });

  it("cannot change a personal agent's tools or make a template personal", async () => {
    const { body } = await call("POST", "/api/personal-agents", { name: "Steve", job: "Manage my email." }, "operator");
    const id = body.agent!.id;
    const before = store.get(id)!.allowedTools;
    await call("PUT", `/api/agents/templates/${id}`, { allowedTools: ["bash"], personal: { jobs: [] } }, "operator", handleAgentRoutes);
    expect(store.get(id)!.allowedTools).toEqual(before);
    expect(store.get(id)!.personal!.jobs).toHaveLength(1);
    await call("PUT", "/api/agents/templates/builtin-researcher", { personal: { jobs: [] } }, "operator", handleAgentRoutes);
    expect(store.get("builtin-researcher")!.personal).toBeUndefined();
  });
});

// A saved agent and the chat it already lives in become a personal agent
// without losing either (Greg, 2026-11-29: Mya, built before the Agents
// heading existed, with ~8,000 characters of instructions and a chat history):
// under its own name it becomes the agent; under a new one it is copied.
describe("POST /api/personal-agents from what the user already has", () => {
  const MYA_RULES = "Keep the family calendars. ".repeat(320).trim();

  function savedAgent(name: string) {
    return store.create({ name, role: name.toLowerCase(), description: "Calendar and Trello", systemPrompt: MYA_RULES, allowedTools: ["bash", "read"], icon: "🗓" });
  }

  it("under a new name, starts a copy of the role (its icon and instructions) and leaves the role a role; a name taken is refused", async () => {
    const olivia = savedAgent("Olivia");
    const r = await call("POST", "/api/personal-agents", { fromAgent: olivia.id, name: "Donna" }, "operator");
    expect(r.status).toBe(200);
    const donna = store.get(r.body.agent!.id)!;
    expect(donna.name).toBe("Donna");
    expect(donna.id).not.toBe(olivia.id);
    expect(donna.systemPrompt).toBe(MYA_RULES);
    expect(donna.icon).toBe("🗓");
    expect(donna.personal?.jobs[0].purpose).toBe("Calendar and Trello");
    expect(store.get(olivia.id)!.name).toBe("Olivia");
    expect(store.get(olivia.id)!.personal).toBeUndefined();
    store.delete(olivia.id);
    const rita = savedAgent("Rita");
    const clash = await call("POST", "/api/personal-agents", { fromAgent: rita.id, name: "donna" }, "operator");
    expect(clash.status).toBe(409);
    expect(clash.body.error).toMatch(/An agent named "donna" already exists/);
    expect(store.get(rita.id)!.personal).toBeUndefined();
    store.delete(rita.id);
  });

  it("turns a saved agent into a personal agent in place, keeping its name, icon and full instructions", async () => {
    const mya = savedAgent("Mya");
    const r = await call("POST", "/api/personal-agents", { fromAgent: mya.id, chatId: "chat-mya-history" }, "operator");
    expect(r.status).toBe(200);
    const after = store.get(mya.id)!;
    expect(after.personal?.jobs[0].purpose).toBe("Calendar and Trello");
    expect(after.name).toBe("Mya");
    expect(after.icon).toBe("🗓");
    expect(after.systemPrompt).toBe(MYA_RULES);
    expect(after.allowedTools).not.toContain("bash");
    // Her chat, history and all: nothing new is saved over it.
    expect(r.body.agent!.chatId).toBe("chat-mya-history");
    expect(boundAgentOf("chat-mya-history")).toBe(mya.id);
    expect(saveSession).not.toHaveBeenCalled();
  });

  it("adopts an existing chat for a new agent too, with instructions given at creation", async () => {
    const r = await call("POST", "/api/personal-agents", { name: "Doug", job: "Books.", instructions: "Be brief.", chatId: "chat-another" }, "operator");
    expect(r.status).toBe(200);
    expect(r.body.agent!.chatId).toBe("chat-another");
    expect(store.get(r.body.agent!.id)!.systemPrompt).toBe("Be brief.");
  });

  it("refuses a chat that is not the user's own, does not exist, or already belongs to an agent", async () => {
    for (const chatId of ["appchat-abc-mya", "agent-run-1", "chat-missing"]) {
      const r = await call("POST", "/api/personal-agents", { name: "Olivia", job: "Notes.", chatId }, "operator");
      expect(r.status, chatId).toBe(400);
    }
    const first = await call("POST", "/api/personal-agents", { name: "Olivia", job: "Notes.", chatId: "chat-another" }, "operator");
    expect(first.status).toBe(200);
    const second = await call("POST", "/api/personal-agents", { name: "Pat", job: "Notes.", chatId: "chat-another" }, "operator");
    expect(second.status).toBe(400);
  });

  it("saves an agent as a role under a name of its own, the user's only; the roles list marks which are built in", async () => {
    const made = await call("POST", "/api/personal-agents", { name: "Mya", job: "Calendars.", instructions: MYA_RULES }, "operator");
    const id = made.body.agent!.id;
    const path = `/api/personal-agents/${id}/save-as-role`;
    expect((await call("POST", path, { name: "Calendar keeper" }, "agent", handleAgentRoutes)).status).toBe(403);
    const saved = await call("POST", path, { name: "Calendar keeper" }, "operator", handleAgentRoutes);
    expect(saved.status).toBe(200);
    const role = store.findByName("Calendar keeper")!;
    expect(role).toMatchObject({ role: "calendar-keeper", systemPrompt: MYA_RULES });
    expect(role.personal).toBeUndefined();
    expect((await call("POST", path, { name: "Mya" }, "operator", handleAgentRoutes)).status).toBe(409);
    const roles = (await call("GET", "/api/agents/templates", undefined, "operator", handleAgentRoutes)).body as unknown as Array<{ id: string; builtIn: boolean }>;
    expect(roles.find((r) => r.id === "builtin-researcher")?.builtIn).toBe(true);
    expect(roles.find((r) => r.id === "app-builder")?.builtIn).toBe(true);
    expect(roles.find((r) => r.id === role.id)?.builtIn).toBe(false);
    store.delete(role.id);
  });

  it("starts from a built-in role only under a name of its own: the role stays built in", async () => {
    const unnamed = await call("POST", "/api/personal-agents", { fromAgent: "builtin-researcher" }, "operator");
    expect(unnamed.status).toBe(400);
    expect(unnamed.body.error).toMatch(/Give the agent a name of its own/);
    const rita = await call("POST", "/api/personal-agents", { fromAgent: "builtin-researcher", name: "Rita" }, "operator");
    expect(rita.status).toBe(200);
    expect(store.get(rita.body.agent!.id)!.systemPrompt).toBe(store.get("builtin-researcher")!.systemPrompt);
    expect(store.get("builtin-researcher")?.personal).toBeUndefined();
  });

  it("takes instructions of about 8,000 characters, and refuses more than 32,000", async () => {
    const created = await call("POST", "/api/personal-agents", { name: "Long", job: "x", instructions: MYA_RULES }, "operator");
    expect(created.status).toBe(200);
    const tooLong = await call("PATCH", `/api/personal-agents/${created.body.agent!.id}`, { instructions: "y".repeat(32_001) }, "operator");
    expect(tooLong.status).toBe(400);
  });
});
