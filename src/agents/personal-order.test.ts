// The order the user puts their agents in (personal-order.ts): every list of
// them (sidebar, hub, phone) reads listPersonalAgents, so one saved order
// shows everywhere. Greg: Donna above Mya.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerContext } from "../server-context.js";
import type { Role } from "../rbac.js";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-agent-order-"));

const { AgentTemplateStore } = await import("../agent-store/index.js");
const personal = await import("./personal.js");
const { reorderPersonalAgents } = await import("./personal-order.js");
const { handleAgentOrderRoute } = await import("../routes/agents/personal.js");

const store = AgentTemplateStore.getInstance();
const names = () => personal.listPersonalAgents().map((a) => a.name);
const make = (name: string) => personal.createPersonalAgent({ name, job: `${name}'s job`, chatId: `chat-${name.toLowerCase()}-order` }).id;

afterEach(() => { for (const template of store.list()) if (template.personal) personal.deletePersonalAgent(template.id); });

describe("the user's order of their agents", () => {
  it("is by name until the user moves one, then theirs; a new agent comes after the placed ones", () => {
    const mya = make("Mya");
    const donna = make("Donna");
    make("Bob");
    expect(names()).toEqual(["Bob", "Donna", "Mya"]);
    expect(reorderPersonalAgents([donna, mya, "not-an-agent"])).toBe(true);
    expect(names()).toEqual(["Donna", "Mya", "Bob"]);
    make("Alfie");
    expect(names()).toEqual(["Donna", "Mya", "Bob", "Alfie"]);
    expect(reorderPersonalAgents(["builtin-coder"])).toBe(false);
  });

  it("survives a change to the agent's settings", () => {
    const mya = make("Mya");
    const donna = make("Donna");
    reorderPersonalAgents([mya, donna]);
    personal.updatePersonalAgent(mya, { instructions: "Keep the calendars." });
    expect(names()).toEqual(["Mya", "Donna"]);
  });

  it("gives each agent it moves a new version", () => {
    const mya = make("Mya");
    const donna = make("Donna");
    const versions = () => new Map(personal.listPersonalAgents().map((a) => [a.id, a.version]));
    const before = versions();
    reorderPersonalAgents([mya, donna]);
    const after = versions();
    expect(after.get(mya)).not.toBe(before.get(mya));
    expect(after.get(donna)).not.toBe(before.get(donna));
  });

  it("is saved through POST /api/personal-agents/order, by the user only, and tells the tabs", async () => {
    const mya = make("Mya");
    const donna = make("Donna");
    const broadcastAll = vi.fn();
    const call = async (body: unknown, role: Role = "operator") => {
      const req = Readable.from([Buffer.from(JSON.stringify(body))]) as Readable & { headers: Record<string, string> };
      req.headers = {};
      const res = { status: 0, body: "", writeHead(status: number) { res.status = status; return res; }, end(chunk?: string) { if (chunk) res.body = chunk; return res; } };
      type Args = Parameters<typeof handleAgentOrderRoute>;
      const ctx = { agentTemplateStore: store, broadcastAll } as unknown as ServerContext;
      await handleAgentOrderRoute("POST", new URL("http://127.0.0.1/api/personal-agents/order"), req as unknown as Args[2], res as unknown as Args[3], ctx, role);
      return { status: res.status, body: res.body ? JSON.parse(res.body) : {} };
    };
    expect((await call({ ids: [mya, donna] }, "agent")).status).toBe(403);
    const ok = await call({ ids: [mya, donna] });
    expect(ok.status).toBe(200);
    expect(ok.body.agents.map((a: { name: string }) => a.name)).toEqual(["Mya", "Donna"]);
    expect(broadcastAll).toHaveBeenCalledWith(expect.objectContaining({ type: "settings_changed" }));
    expect((await call({ ids: [] })).status).toBe(400);
  });
});
