/**
 * A personal agent's background run goes through the one spawn door, is homed
 * in the agent's chat, and is bound to the agent: its tools, its connectors
 * (for a job's run, that job's), and the personal-agent approval rules.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PersonalAgentTemplate } from "./personal.js";

/** Only the session is known. */
const NO_WORK = { operationId: undefined, callContext: undefined };

const dataDir = mkdtempSync(join(tmpdir(), "lax-personal-runs-"));
process.env.LAX_DATA_DIR = dataDir;

const { AgentTemplateStore } = await import("../agent-store/index.js");
const { IntegrationRegistry, setActiveIntegrationRegistry } = await import("../integrations/index.js");
const { transportTools } = await import("../integrations/types.js");
const { MCPManager } = await import("../mcp-client/index.js");
const { agentBindings, boundAgentConnectors, boundAgentOf, boundAgentSecretRefusal, isBoundAgentRun } = await import("../session/agent-binding.js");
const { checkSessionPolicy } = await import("../session/policy.js");
const { hiddenForSession, toolsTagged } = await import("../tool-registry.js");
const { getActiveProfile, getRiskDecision, getToolDecision } = await import("../approval-decision.js");
const { PERSONAL_AGENT_PROFILE } = await import("../autonomy/profiles.js");
const { clearSessionProfile, setSessionProfile } = await import("../autonomy/profile-store.js");
const { registerAgentRunDriver, _resetAgentRunDriverForTest } = await import("./runtime.js");
const personal = await import("./personal.js");
const { personalRunPrompt, personalRunTools, runSessionOf, startPersonalAgentRun } = await import("./personal-runs.js");

type DriverRequest = Parameters<Parameters<typeof registerAgentRunDriver>[0]>[0];

const store = AgentTemplateStore.getInstance();
const EMAIL_TOOLS = transportTools("smtp_imap");
const [API_TOOL] = toolsTagged("http-api");
const started: DriverRequest[] = [];
let n = 0;

function steve(connectors: string[] = []) {
  const name = `Steve ${++n}`;
  const chatId = `chat-steve-run-${n}`;
  const agent = personal.createPersonalAgent({ name, job: "Manage my email.", chatId });
  if (connectors.length) personal.updatePersonalAgent(agent.id, { connectors });
  return { id: agent.id, chatId, name, jobId: agent.jobs[0].id };
}

beforeEach(() => {
  started.length = 0;
  const registry = new IntegrationRegistry(dataDir, { has: () => true });
  registry.markInstalled("github", true);
  registry.markInstalled("email", true);
  setActiveIntegrationRegistry(registry);
  vi.spyOn(MCPManager.getInstance(), "listServers").mockReturnValue([]);
  registerAgentRunDriver(async (req) => { started.push(req); return { result: "Read 3 mails; 1 reply is waiting for approval.", success: true }; });
});

afterEach(() => {
  for (const template of store.list()) if (template.personal) store.delete(template.id);
  setActiveIntegrationRegistry(null);
  _resetAgentRunDriverForTest();
  vi.restoreAllMocks();
});

describe("startPersonalAgentRun", () => {
  it("starts a run homed in the agent's chat, told who it is and that nobody is watching", () => {
    const { id, chatId, name, jobId } = steve(["integration:email"]);
    const ref = startPersonalAgentRun({ agentId: id, jobId, appAuthored: true });
    expect(started).toHaveLength(1);
    const req = started[0];
    expect(req.agentId).toBe(ref.runId);
    expect(req.templateId).toBe(id);
    expect(req.parentSessionId).toBe(chatId);
    expect(req.name).toBe(`${name} · Manage my email.`);
    expect(req.harnessAuthoredTask).toBe(true);
    expect(req.task).toContain("Manage my email.");
    expect(req.systemPrompt).toContain(`You are ${name}`);
    expect(req.systemPrompt).toContain("Nobody is watching this run");
    expect(req.systemPrompt).toContain("waits for the user's approval");
  });

  it("binds the run's session to the agent, and leaves the chat the agent's chat", () => {
    const { id, chatId, jobId } = steve();
    const ref = startPersonalAgentRun({ agentId: id, jobId, appAuthored: true });
    const run = runSessionOf(ref.runId);
    expect(boundAgentOf(run)).toBe(id);
    expect(isBoundAgentRun(run)).toBe(true);
    expect(isBoundAgentRun(chatId)).toBe(false);
    expect(agentBindings().chatOf(id)).toBe(chatId);
  });

  it("gives the run what the agent started with plus what its connectors carry, and the fence agrees", () => {
    const { id, jobId } = steve(["integration:email"]);
    const ref = startPersonalAgentRun({ agentId: id, jobId, appAuthored: true });
    const tools = started[0].tools ?? [];
    for (const tool of EMAIL_TOOLS) expect(tools, tool).toContain(tool);
    expect(tools).toContain("memory_search");
    expect(tools).not.toContain(API_TOOL);
    const run = runSessionOf(ref.runId);
    expect(checkSessionPolicy(run, EMAIL_TOOLS[0], {})).toBeNull();
    expect(checkSessionPolicy(run, API_TOOL, { url: "https://api.github.com/user" })).toMatch(/^Blocked/);
    expect(hiddenForSession("agent_whoami", run)).toMatch(/not one of this agent's tools/);
  });

  it("a run for a job that names its own connectors holds those only; the chat keeps them all", () => {
    const { id, chatId } = steve(["integration:email", "integration:github"]);
    const agent = personal.updatePersonalAgent(id, { jobs: [
      { name: "Email", purpose: "Manage my email.", connectors: ["integration:email"] },
      { name: "Code", purpose: "Watch my repositories.", connectors: ["integration:github"] },
      { name: "Everything", purpose: "Whatever comes up." },
    ] });
    const [email, code, everything] = agent.jobs;
    const template = store.get(id) as PersonalAgentTemplate;
    expect(personalRunTools(template, email.id)).toContain(EMAIL_TOOLS[0]);
    expect(personalRunTools(template, email.id)).not.toContain(API_TOOL);
    expect(personalRunTools(template, code.id)).toContain(API_TOOL);
    expect(personalRunTools(template, code.id)).not.toContain(EMAIL_TOOLS[0]);
    expect(personalRunTools(template, everything.id)).toEqual(expect.arrayContaining([EMAIL_TOOLS[0], API_TOOL]));

    const run = runSessionOf(startPersonalAgentRun({ agentId: id, jobId: email.id, appAuthored: true }).runId);
    expect([...boundAgentConnectors(run)!]).toEqual(["integration:email"]);
    expect(checkSessionPolicy(run, API_TOOL, { url: "https://api.github.com/user" })).toMatch(/^Blocked/);
    expect(boundAgentSecretRefusal("GITHUB_TOKEN", run)).toMatch(/belongs to no service switched on/);
    expect([...boundAgentConnectors(chatId)!].sort()).toEqual(["integration:email", "integration:github"]);
    expect(boundAgentSecretRefusal("GITHUB_TOKEN", chatId)).toBeUndefined();
  });

  it("takes a one-off task with no job", () => {
    const { id } = steve();
    startPersonalAgentRun({ agentId: id, task: "Find the cheapest flight to Austin on Friday.", appAuthored: false });
    expect(started[0].task).toBe("Find the cheapest flight to Austin on Friday.");
    expect(started[0].harnessAuthoredTask).toBe(false);
    expect(started[0].systemPrompt).toContain("You were asked to do the task below on your own");
  });

  it("refuses a run with nothing to run, an unknown job, an agent that is not personal, and one with no chat", () => {
    const { id } = steve();
    expect(() => startPersonalAgentRun({ agentId: id, appAuthored: true })).toThrow(/needs a task or a job/);
    expect(() => startPersonalAgentRun({ agentId: id, jobId: "job-deadbeef", appAuthored: true })).toThrow(/No such job/);
    expect(() => startPersonalAgentRun({ agentId: "builtin-researcher", task: "x", appAuthored: true })).toThrow(/No such agent/);
    agentBindings().clearAgent(id);
    expect(() => startPersonalAgentRun({ agentId: id, task: "x", appAuthored: true })).toThrow(/has no chat to report to/);
    expect(started).toEqual([]);
  });
});

describe("what a personal agent's sessions run under", () => {
  it("the personal-agent rules: reads on its own, asks before anything that acts", () => {
    const { id, chatId, jobId } = steve();
    const run = runSessionOf(startPersonalAgentRun({ agentId: id, jobId, appAuthored: true }).runId);
    for (const sid of [chatId, run]) {
      expect(getActiveProfile(sid, NO_WORK)).toBe(PERSONAL_AGENT_PROFILE);
      expect(getToolDecision("memory_search", sid, NO_WORK)).toBe("allow");
      expect(getToolDecision("web_fetch", sid, NO_WORK)).toBe("allow");
      for (const risk of ["workspace-write", "shell", "network-write", "external-comms", "destructive", "money", "secrets", "publish"] as const) {
        expect(getRiskDecision(risk, sid, NO_WORK), risk).toBe("ask");
      }
    }
  });

  it("whatever profile the user runs under, and whatever is pinned on the session", () => {
    const { id, chatId, jobId } = steve();
    const run = runSessionOf(startPersonalAgentRun({ agentId: id, jobId, appAuthored: true }).runId);
    for (const sid of [chatId, run]) {
      setSessionProfile(sid, "Autonomous");
      try { expect(getRiskDecision("external-comms", sid, NO_WORK)).toBe("ask"); } finally { clearSessionProfile(sid); }
    }
    // An ordinary session pinned to Autonomous is still Autonomous.
    setSessionProfile("chat-an-ordinary-one", "Autonomous");
    try { expect(getRiskDecision("external-comms", "chat-an-ordinary-one", NO_WORK)).toBe("allow"); } finally { clearSessionProfile("chat-an-ordinary-one"); }
  });
});

describe("the run's prompt", () => {
  it("names the job it is for", () => {
    const { id } = steve();
    const template = store.get(id) as PersonalAgentTemplate;
    expect(personalRunPrompt(template, template.personal.jobs[0])).toContain(`running your "${template.personal.jobs[0].name}" job`);
  });
});
