/**
 * Pins the canonical agent layer contract:
 *
 *   1. AgentCatalog.list() is the template store: every built-in role
 *      (src/agent-store/template-defaults.ts) appears exactly once, under
 *      its builtin-<role> id, plus the user's own templates.
 *
 *   2. AgentCatalog.get() resolves by canonical id AND by role slug —
 *      both forms must work during the migration.
 *
 *   3. invokeAgent() throws AgentNotFoundError for unknown names,
 *      not a generic Error — callers can catch the specific shape.
 *
 * Why this is the canonical contract: every future consumer (delegate
 * tool, agency_list_roles, CEO heartbeat, agents UI) is going to
 * dispatch through this layer. Breaking the merge logic silently fails
 * downstream consumers by name. These tests make that loud.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { AgentCatalog } from "../src/agents/catalog.js";
import { invokeAgent, AgentNotFoundError, applyProjectToolGate } from "../src/agents/invoke.js";
import { createAgentTools } from "../src/agents/tools.js";
import { builtInTemplateDefaults } from "../src/agent-store/template-defaults.js";
import { AgentTemplateStore, ProjectStore } from "../src/agent-store/index.js";
import { ProjectRosterStore } from "../src/project-rosters.js";
import { Handler } from "../src/agency/handler.js";
import { unifiedRegistry } from "../src/tools/registry.js";
import type { Audience, ToolDefinition } from "../src/types.js";

describe("AgentCatalog — one definition per role", () => {
  beforeEach(() => {
    AgentCatalog._resetForTest();
  });

  it("lists every template in the store", () => {
    const templates = AgentTemplateStore.getInstance().list();
    const list = AgentCatalog.getInstance().list();
    for (const t of templates) expect(list.some((d) => d.id === t.id)).toBe(true);
  });

  it("has each built-in role once, under its built-in id", () => {
    const list = AgentCatalog.getInstance().list();
    for (const d of builtInTemplateDefaults()) {
      expect(list.filter((x) => x.id === d.id)).toHaveLength(1);
      expect(AgentCatalog.getInstance().get(d.role)?.id).toBe(d.id);
    }
  });

  it("keeps the ids the five roles that used to live in agency/agent-roles.ts resolved to", () => {
    for (const role of ["monitor", "designer", "ops", "communicator", "social-media"]) {
      const def = AgentCatalog.getInstance().get(role);
      expect(def?.id).toBe(`builtin-${role}`);
      expect(def!.allowedTools.length).toBeGreaterThan(0);
      expect(def!.systemPrompt).toContain("1. ");
    }
  });

  it("carries a built-in role's icon", () => {
    const list = AgentCatalog.getInstance().list();
    const ceo = list.find((d) => d.role === "ceo");
    expect(ceo).toBeDefined();
    expect(ceo!.id).toBe("builtin-ceo");
    expect(ceo!.icon).toBe("👔");
  });

  it("ships the generic Worker role for one-off tasks that don't fit a specialist", () => {
    // Worker is the escape hatch for delegations where no named
    // specialist applies (per docs/history/canonical-agent-design.md Q1). It MUST
    // be in the catalog so agent_spawn(agent: "worker", ...) always
    // resolves — otherwise the supervisor has to pick a wrong fit.
    const worker = AgentCatalog.getInstance().get("worker");
    expect(worker).toBeDefined();
    expect(worker!.id).toBe("builtin-worker");
    expect(worker!.role).toBe("worker");
    // Broad-ish tool surface so it can actually do generic work.
    expect(worker!.allowedTools).toContain("read");
    expect(worker!.allowedTools).toContain("write");
    expect(worker!.allowedTools).toContain("bash");
  });

  it("strips org metadata from templates (hired/reportsTo/budget)", () => {
    const list = AgentCatalog.getInstance().list();
    const researcher = list.find((d) => d.role === "researcher");
    expect(researcher).toBeDefined();
    // AgentDefinition shape has no hired/reportsTo/heartbeat fields.
    // These belong on OrganizationMember, not on the definition.
    expect(researcher).not.toHaveProperty("hired");
    expect(researcher).not.toHaveProperty("reportsTo");
    expect(researcher).not.toHaveProperty("heartbeatSchedule");
    expect(researcher).not.toHaveProperty("budget");
  });
});

describe("AgentCatalog.get — id and role slug both resolve", () => {
  beforeEach(() => {
    AgentCatalog._resetForTest();
  });

  it("resolves by role slug", () => {
    const r = AgentCatalog.getInstance().get("researcher");
    expect(r).toBeDefined();
    expect(r!.role).toBe("researcher");
  });

  it("resolves by canonical id", () => {
    const r = AgentCatalog.getInstance().get("builtin-researcher");
    expect(r).toBeDefined();
    expect(r!.role).toBe("researcher");
  });

  it("returns undefined for unknown names", () => {
    expect(AgentCatalog.getInstance().get("nonsense-agent")).toBeUndefined();
  });
});

describe("invokeAgent — error shape", () => {
  it("throws AgentNotFoundError for unknown ids", () => {
    expect(() => invokeAgent("does-not-exist", "do a thing")).toThrow(AgentNotFoundError);
  });

  it("AgentNotFoundError carries the requested name in the message", () => {
    try {
      invokeAgent("does-not-exist", "do a thing");
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(AgentNotFoundError);
      expect((e as Error).message).toContain("does-not-exist");
    }
  });
});

describe("AgentCatalog — project scoping", () => {
  let testProjectId: string | null = null;

  beforeEach(() => {
    AgentCatalog._resetForTest();
  });

  afterEach(() => {
    if (testProjectId) {
      // Tear down roster entries we seeded so the next fixture starts clean.
      const rosterStore = ProjectRosterStore.getInstance();
      for (const r of rosterStore.listByProject(testProjectId)) {
        rosterStore.remove(testProjectId, r.agentId);
      }
      ProjectStore.getInstance().delete(testProjectId);
      testProjectId = null;
    }
  });

  function createTestProject(agentIds: string[], allowedTools?: string[]): string {
    const p = ProjectStore.getInstance().create({
      name: "test-scope-fixture",
      description: "transient fixture for canonical scoping tests",
      agentIds,
      ...(allowedTools !== undefined ? { allowedTools } : {}),
    });
    // Post-L3, ProjectRosterStore is the source of truth for membership.
    // Project.agentIds is a vestigial denorm; the catalog reads from the
    // roster. Seed roster entries so the fixture matches real hire flow.
    const rosterStore = ProjectRosterStore.getInstance();
    for (const agentId of agentIds) rosterStore.upsert(p.id, agentId);
    testProjectId = p.id;
    return p.id;
  }

  it("list(scope) filters to the project's roster", () => {
    const projectId = createTestProject(["builtin-researcher", "builtin-writer"]);
    const scoped = AgentCatalog.getInstance().list({ projectId });
    expect(scoped).toHaveLength(2);
    const ids = scoped.map((d) => d.id).sort();
    expect(ids).toEqual(["builtin-researcher", "builtin-writer"]);
  });

  it("list(scope) returns empty for a non-existent project", () => {
    const scoped = AgentCatalog.getInstance().list({ projectId: "proj-does-not-exist" });
    expect(scoped).toEqual([]);
  });

  it("list(scope) silently skips roster ids the catalog doesn't recognize", () => {
    const projectId = createTestProject(["builtin-researcher", "tpl-ghost-agent-deleted"]);
    const scoped = AgentCatalog.getInstance().list({ projectId });
    expect(scoped).toHaveLength(1);
    expect(scoped[0].id).toBe("builtin-researcher");
  });

  it("get(role, scope) prefers the roster but soft-falls-back to the full catalog", () => {
    // Contract changed in b5feb9bf ("soft-fallback agent resolution past
    // missing/empty/non-member project scope"): scope on the SPAWN path
    // (get) is a PREFERENCE, not a permission gate. A roster member still
    // resolves via the scoped path; an off-roster agent that exists in the
    // global catalog falls back instead of returning undefined. Only the
    // DISPLAY path (list(scope)) stays hard-scoped to the roster. get() now
    // returns undefined ONLY when nothing in the entire catalog matches.
    const projectId = createTestProject(["builtin-researcher"]);
    expect(AgentCatalog.getInstance().get("researcher", { projectId })?.id).toBe("builtin-researcher");
    // CEO is off-roster but exists globally → soft fallback resolves it.
    expect(AgentCatalog.getInstance().get("ceo", { projectId })?.role).toBe("ceo");
    // A role that exists nowhere still misses.
    expect(AgentCatalog.getInstance().get("totally-unknown-role-xyz", { projectId })).toBeUndefined();
  });

  it("invokeAgent soft-falls-back for an off-roster agent, but throws when nothing matches", () => {
    // Per b5feb9bf, off-roster-but-cataloged agents resolve via fallback
    // (projects are an organizational grouping, not a hard permission
    // boundary). AgentNotFoundError now fires only when the id/role matches
    // nothing in the entire catalog.
    const projectId = createTestProject(["builtin-researcher"]);
    expect(invokeAgent("ceo", "do a thing", { scope: { projectId } }).definition.role).toBe("ceo");
    expect(() => invokeAgent("totally-unknown-role-xyz", "do a thing", { scope: { projectId } })).toThrow(
      AgentNotFoundError,
    );
  });
});

describe("createAgentTools — three primitives for delegating agents", () => {
  it("exposes exactly agent_list, agent_spawn, agent_create", () => {
    const names = createAgentTools().map((t) => t.name).sort();
    expect(names).toEqual(["agent_create", "agent_list", "agent_spawn"]);
  });

  it("agent_list returns formatted catalog rows", async () => {
    const tool = createAgentTools().find((t) => t.name === "agent_list");
    expect(tool).toBeDefined();
    const res = await tool!.execute({}, new AbortController().signal);
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("Researcher");
    expect(res.content).toContain("role: researcher");
  });

  it("agent_list orders CEO first, specialists in the middle, Worker last", async () => {
    // The catalog's underlying order is by updatedAt — wrong for a
    // discovery list. The tool imposes a stable display order so the
    // generic Worker doesn't outrank specialists. Verifies the contract
    // user-facing: CEO row appears before Researcher row, which appears
    // before Worker row, when all three are present.
    const tool = createAgentTools().find((t) => t.name === "agent_list");
    const res = await tool!.execute({}, new AbortController().signal);
    expect(res.isError).toBeFalsy();
    const content = res.content as string;
    const ceoIdx = content.indexOf("role: ceo");
    const researcherIdx = content.indexOf("role: researcher");
    const workerIdx = content.indexOf("role: worker");
    expect(ceoIdx).toBeGreaterThan(-1);
    expect(researcherIdx).toBeGreaterThan(-1);
    expect(workerIdx).toBeGreaterThan(-1);
    expect(ceoIdx).toBeLessThan(researcherIdx);
    expect(researcherIdx).toBeLessThan(workerIdx);
  });

  it("agent_spawn rejects unknown agents with AgentNotFoundError text", async () => {
    const tool = createAgentTools().find((t) => t.name === "agent_spawn");
    expect(tool).toBeDefined();
    const res = await tool!.execute({ agent: "does-not-exist", task: "x", when_done: "wake_me" }, new AbortController().signal);
    expect(res.isError).toBe(true);
    expect(res.content).toContain("does-not-exist");
  });

  it("agent_create rejects empty allowed_tools", async () => {
    const tool = createAgentTools().find((t) => t.name === "agent_create");
    expect(tool).toBeDefined();
    const res = await tool!.execute(
      { name: "x", role: "x", system_prompt: "x", allowed_tools: [] },
      new AbortController().signal,
    );
    expect(res.isError).toBe(true);
    expect(res.content).toContain("allowed_tools");
  });

  // agent_create checks names against the live registry, which boot fills;
  // these tests register the tools they name, as boot would.
  const stub = (name: string, audiences?: Audience[]): ToolDefinition => ({
    name, description: name, parameters: { type: "object", properties: {} }, execute: async () => ({ content: "" }),
    ...(audiences ? { audiences } : {}),
  });
  const STUBS = [stub("read", ["spawned-agent"]), stub("write", ["spawned-agent"]), stub("agent_create"), stub("mcp_slack_send")];
  beforeEach(() => { for (const t of STUBS) unifiedRegistry.register(t); });
  afterEach(() => { for (const t of STUBS) unifiedRegistry.unregister(t.name); });

  it("agent_create says where the role it saved is, so it never appears unexplained", async () => {
    const create = createAgentTools().find((t) => t.name === "agent_create")!;
    const res = await create.execute({ name: "Test Saved Role", role: "test-saved-role", system_prompt: "x", allowed_tools: ["read"] }, new AbortController().signal);
    try {
      expect(res.isError).toBeFalsy();
      expect(res.content).toMatch(/Tell the user it is saved as a role on this computer: it is under Roles for hand-offs on the Agents page/);
    } finally {
      const saved = AgentTemplateStore.getInstance().findByName("Test Saved Role");
      if (saved) AgentTemplateStore.getInstance().delete(saved.id);
    }
  });

  it("agent_create refuses a name no tool answers to, so an agent never silently lacks a tool", async () => {
    const create = createAgentTools().find((t) => t.name === "agent_create")!;
    const res = await create.execute({ name: "x", role: "x", system_prompt: "x", allowed_tools: ["read", "slack_send"] }, new AbortController().signal);
    expect(res.isError).toBe(true);
    expect(res.content).toContain("slack_send");
    expect(AgentTemplateStore.getInstance().findByName("x")).toBeNull();
  });

  it("an agent may grant what a spawned agent may hold plus its own tools, never a main-chat-only tool", async () => {
    const store = AgentTemplateStore.getInstance();
    const parent = store.create({ name: "Test Hiring Lead", role: "test-hiring-lead", systemPrompt: "x", allowedTools: ["read", "mcp_slack_*"], description: "fixture" });
    const { agentId } = Handler.getInstance().attachExternalRun({ name: parent.name, role: parent.role, task: "hire", templateId: parent.id });
    const create = createAgentTools().find((t) => t.name === "agent_create")!;
    try {
      const res = await create.execute({
        name: "Test Hired Slack Poster", role: "test-hired-poster", system_prompt: "x",
        allowed_tools: ["read", "write", "agent_create", "mcp_slack_*"], _sessionId: `agent-${agentId}`,
      }, new AbortController().signal);
      expect(res.isError).toBeFalsy();
      expect(res.content).toContain("Not granted (an agent cannot give these): agent_create");
      const hired = store.list().find((t) => t.role === "test-hired-poster")!;
      expect(hired.allowedTools).toEqual(["read", "write", "mcp_slack_*"]);
    } finally {
      for (const t of store.list()) if (t.role.startsWith("test-hir")) store.delete(t.id);
      Handler.getInstance().finalizeExternalRun(agentId, { result: "", success: true });
      AgentCatalog._resetForTest();
    }
  });

  it("agent_create adds a new agent to the catalog and makes it visible to agent_list", async () => {
    AgentCatalog._resetForTest();
    const tools = createAgentTools();
    const create = tools.find((t) => t.name === "agent_create")!;
    const list = tools.find((t) => t.name === "agent_list")!;

    const created = await create.execute({
      name: "Test Compliance Reviewer",
      role: "test-compliance-reviewer",
      system_prompt: "Review for compliance gaps.",
      allowed_tools: ["read", "write"],
      description: "Test fixture — delete after test",
    }, new AbortController().signal);
    expect(created.isError).toBeFalsy();

    try {
      const after = await list.execute({}, new AbortController().signal);
      expect(after.content).toContain("Test Compliance Reviewer");
      expect(after.content).toContain("role: test-compliance-reviewer");
    } finally {
      // Cleanup — find the fixture and delete it. AgentTemplateStore.create
      // assigns a "tpl-<rand>" id; we locate it by role since that's stable.
      const store = AgentTemplateStore.getInstance();
      const fixture = store.list().find((t) => t.role === "test-compliance-reviewer");
      if (fixture) store.delete(fixture.id);
      AgentCatalog._resetForTest();
    }
  });
});

describe("applyProjectToolGate — tool intersection", () => {
  let testProjectId: string | null = null;

  afterEach(() => {
    if (testProjectId) {
      ProjectStore.getInstance().delete(testProjectId);
      testProjectId = null;
    }
  });

  function createProjectWithTools(allowedTools: string[] | undefined): string {
    const p = ProjectStore.getInstance().create({
      name: "test-tool-gate-fixture",
      description: "transient fixture",
      agentIds: [],
      ...(allowedTools !== undefined ? { allowedTools } : {}),
    });
    testProjectId = p.id;
    return p.id;
  }

  it("no scope → full surface unchanged", () => {
    const out = applyProjectToolGate(["a", "b", "c"], {});
    expect(out).toEqual(["a", "b", "c"]);
  });

  it("scope with no project.allowedTools → full surface unchanged", () => {
    const projectId = createProjectWithTools(undefined);
    const out = applyProjectToolGate(["a", "b", "c"], { scope: { projectId } });
    expect(out).toEqual(["a", "b", "c"]);
  });

  it("scope with empty project.allowedTools → full surface unchanged", () => {
    // Empty array means "no restriction declared," same as undefined.
    // A project owner who wants to grant nothing must use a different
    // mechanism — this is a deliberate ergonomic choice so a default
    // {allowedTools: []} doesn't accidentally lock every agent out.
    const projectId = createProjectWithTools([]);
    const out = applyProjectToolGate(["a", "b", "c"], { scope: { projectId } });
    expect(out).toEqual(["a", "b", "c"]);
  });

  it("intersects when project.allowedTools is set", () => {
    const projectId = createProjectWithTools(["read", "write"]);
    const out = applyProjectToolGate(["read", "write", "bash", "edit"], { scope: { projectId } });
    expect(out).toEqual(["read", "write"]);
  });
});
