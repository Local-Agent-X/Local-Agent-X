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
const { handlePersonalAgentRoutes, PERSONAL_AGENTS_CHANGED_FRAME } = await import("./personal.js");
const { handleAgentRoutes } = await import("./handlers.js");

type Args = Parameters<typeof handlePersonalAgentRoutes>;
interface AgentBody { id: string; name: string; chatId: string | null; jobs: Array<{ id: string; name: string; purpose: string }> }

const store = AgentTemplateStore.getInstance();
const broadcastAll = vi.fn();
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
  const ctx = { agentTemplateStore: store, broadcastAll, saveSession } as unknown as ServerContext;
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

describe("GET, PATCH and DELETE", () => {
  it("lists personal agents only, and anyone may read the list", async () => {
    await call("POST", "/api/personal-agents", { name: "Steve", job: "Manage my email." }, "operator");
    const r = await call("GET", "/api/personal-agents", undefined, "agent");
    expect(r.status).toBe(200);
    expect(r.body.agents!.map((a) => a.name)).toEqual(["Steve"]);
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

describe("connector switches", () => {
  it("lists what is connected to LAX, with nothing that could act: no secrets, no hosts", async () => {
    const registry = new IntegrationRegistry(process.env.LAX_DATA_DIR!, { has: () => true });
    registry.markInstalled("github", true);
    setActiveIntegrationRegistry(registry);
    try {
      const r = await call("GET", "/api/personal-agents/connectors", undefined, "operator");
      expect(r.status).toBe(200);
      const github = (r.body as unknown as { connectors: Array<Record<string, unknown>> }).connectors.find((c) => c.id === "integration:github")!;
      expect(Object.keys(github).sort()).toEqual(["description", "icon", "id", "kind", "name"]);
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
