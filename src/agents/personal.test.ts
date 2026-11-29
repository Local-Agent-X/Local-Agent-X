/**
 * A personal agent is an ordinary agent definition with a `personal` block, one
 * standing chat, and a starting set of tools that can read and remember but
 * cannot send, post, pay, delete or run a command. It also holds a browser
 * (personal-browser.test.ts).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-personal-agents-"));

const { AgentTemplateStore } = await import("../agent-store/index.js");
const { agentBindings, boundAgentIdentity, boundAgentOf } = await import("../session/agent-binding.js");
const { checkSessionPolicy } = await import("../session/policy.js");
const { hiddenForSession, toolsTagged } = await import("../tool-registry.js");
const { classifyToolRisk } = await import("../autonomy/risk.js");
const personal = await import("./personal.js");

const store = AgentTemplateStore.getInstance();
const created: string[] = [];
let n = 0;

function make(name = `Steve ${++n}`, job = "Manage my email and my travel.") {
  const chatId = `chat-${name.toLowerCase().replace(/\W+/g, "-")}`;
  const agent = personal.createPersonalAgent({ name, job, chatId });
  created.push(agent.id);
  return { agent, chatId };
}

afterEach(() => {
  for (const id of created.splice(0)) store.delete(id);
});

describe("createPersonalAgent", () => {
  it("makes one agent definition with a personal block, and binds its chat", () => {
    const { agent, chatId } = make("Steve", "Manage my email and my travel.");
    const template = store.get(agent.id);
    expect(template?.personal?.jobs).toHaveLength(1);
    expect(template?.personal?.jobs[0].purpose).toBe("Manage my email and my travel.");
    expect(template?.role).toBe("steve");
    expect(agent.description).toBe("Manage my email and my travel.");
    expect(agent.chatId).toBe(chatId);
    expect(boundAgentOf(chatId)).toBe(agent.id);
    expect(personal.listPersonalAgents().map((a) => a.id)).toContain(agent.id);
  });

  it("is not listed among the agents that are not personal", () => {
    const { agent } = make();
    const others = store.list().filter((t) => !personal.isPersonalAgent(t)).map((t) => t.id);
    expect(others).not.toContain(agent.id);
    expect(others).toContain("builtin-researcher");
  });

  it("refuses a missing name or job, and a name already in use", () => {
    expect(() => personal.createPersonalAgent({ name: " ", job: "x", chatId: "chat-a" })).toThrow(/name is required/);
    expect(() => personal.createPersonalAgent({ name: "Dotty", job: "", chatId: "chat-a" })).toThrow(/job is/);
    make("Dotty", "Run my social accounts.");
    const again = () => personal.createPersonalAgent({ name: "dotty", job: "x", chatId: "chat-b" });
    expect(again).toThrow(personal.PersonalAgentError);
    expect(again).toThrow(/already exists/);
    expect(boundAgentOf("chat-a")).toBeUndefined();
    expect(boundAgentOf("chat-b")).toBeUndefined();
  });
});

describe("what a new personal agent holds", () => {
  it("starts with nothing that acts on the world", () => {
    const { agent } = make();
    const tools = store.get(agent.id)!.allowedTools;
    expect(tools).toContain("tool_search");
    expect(tools).toContain("memory_search");
    const acting = new Set(["shell", "destructive", "money", "external-comms", "secrets", "publish", "network-write"]);
    expect(tools.filter((name) => acting.has(classifyToolRisk(name)))).toEqual([]);
    const reach = toolsTagged("web-browse", "shell", "http-api", "delegation", "scheduling", "secret-store");
    expect(tools.filter((name) => reach.includes(name))).toEqual([]);
  });

  it("is what its chat reaches: its own tools and no others, while other chats are untouched", () => {
    const { chatId } = make();
    expect(hiddenForSession("memory_search", chatId)).toBeUndefined();
    expect(checkSessionPolicy(chatId, "memory_search")).toBeNull();
    for (const name of toolsTagged("shell", "http-api")) {
      expect(hiddenForSession(name, chatId), name).toMatch(/not one of this agent's tools/);
      expect(checkSessionPolicy(chatId, name), name).toMatch(/^Blocked/);
      expect(hiddenForSession(name, "chat-an-ordinary-one"), name).toBeUndefined();
    }
  });
});

describe("updatePersonalAgent", () => {
  it("renames, re-describes from the jobs and keeps a job's id", () => {
    const { agent } = make("Steve", "Manage my email.");
    const [email] = agent.jobs;
    const next = personal.updatePersonalAgent(agent.id, {
      name: "Steven",
      instructions: "Sign off with my first name only.",
      jobs: [{ id: email.id, name: "Email", purpose: "Manage my email." }, { name: "Travel", purpose: "Book and track my trips." }],
    });
    expect(next.name).toBe("Steven");
    expect(next.jobs.map((j) => j.name)).toEqual(["Email", "Travel"]);
    expect(next.jobs[0].id).toBe(email.id);
    expect(next.jobs[1].id).toMatch(/^job-[a-f0-9]{8}$/);
    expect(next.description).toBe("Manage my email. Book and track my trips.");
    expect(next.instructions).toBe("Sign off with my first name only.");
    expect(store.get(agent.id)?.role).toBe("steven");
  });

  it("refuses an agent left with no job, a taken name, and an agent that is not personal", () => {
    const { agent } = make("Steve", "Manage my email.");
    make("Dotty", "Run my social accounts.");
    expect(() => personal.updatePersonalAgent(agent.id, { jobs: [] })).toThrow(/at least one job/);
    expect(() => personal.updatePersonalAgent(agent.id, { name: "Dotty" })).toThrow(/already exists/);
    expect(() => personal.updatePersonalAgent("builtin-researcher", { name: "X" })).toThrow(/No such agent/);
    expect(personal.updatePersonalAgent(agent.id, { name: "Steve" }).name).toBe("Steve");
  });

  it("never changes the agent's tools", () => {
    const { agent } = make();
    const before = store.get(agent.id)!.allowedTools;
    personal.updatePersonalAgent(agent.id, { allowedTools: ["bash"], jobs: [{ purpose: "Anything." }] } as never);
    expect(store.get(agent.id)!.allowedTools).toEqual(before);
  });
});

describe("the generic template edit", () => {
  it("cannot make an agent personal, or change a personal agent's tools", () => {
    const { agent } = make();
    expect(personal.withoutPersonalAgentFields("builtin-researcher", { name: "R", personal: { jobs: [] }, allowedTools: ["read"] }))
      .toEqual({ name: "R", allowedTools: ["read"] });
    expect(personal.withoutPersonalAgentFields(agent.id, { name: "S", personal: { jobs: [] }, allowedTools: ["bash"] }))
      .toEqual({ name: "S" });
  });
});

describe("deletePersonalAgent", () => {
  it("removes the agent and leaves its chat an ordinary chat", () => {
    const { agent, chatId } = make();
    personal.deletePersonalAgent(agent.id);
    created.splice(created.indexOf(agent.id), 1);
    expect(store.get(agent.id)).toBeNull();
    expect(boundAgentOf(chatId)).toBeUndefined();
    expect(agentBindings().chatOf(agent.id)).toBeNull();
    expect(hiddenForSession("bash", chatId)).toBeUndefined();
    expect(() => personal.deletePersonalAgent(agent.id)).toThrow(/No such agent/);
    expect(() => personal.deletePersonalAgent("builtin-researcher")).toThrow(/No such agent/);
  });
});

describe("who the agent is, in its chat's prompt", () => {
  it("names the agent, its jobs and the user's instructions, and says nothing in any other chat", () => {
    const { agent, chatId } = make("Steve", "Manage my email.");
    personal.updatePersonalAgent(agent.id, { instructions: "Never surface newsletters." });
    const identity = boundAgentIdentity(chatId);
    expect(identity).toContain("You are Steve");
    expect(identity).toContain("Manage my email.");
    expect(identity).toContain("Never surface newsletters.");
    expect(identity).toContain("never an action you take");
    expect(boundAgentIdentity("chat-an-ordinary-one")).toBe("");
  });
});
