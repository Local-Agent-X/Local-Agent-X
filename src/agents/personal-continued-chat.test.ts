// A chat the user goes on in from one of a personal agent's (a fork, a handoff,
// a summary in a new chat) is under that agent's limits and has none of its
// freedoms: it asks for whatever the agent or an ordinary chat would ask for.
// The real agents, bindings and decisions.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "lax-personal-continued-"));
process.env.LAX_DATA_DIR = dataDir;

const { AgentTemplateStore } = await import("../agent-store/index.js");
const { IntegrationRegistry, setActiveIntegrationRegistry } = await import("../integrations/index.js");
const { MCPManager } = await import("../mcp-client/index.js");
const binding = await import("../session/agent-binding.js");
const { chatGoesOnFrom } = await import("../session/chat-goes-on.js");
const { checkSessionPolicy } = await import("../session/policy.js");
const { toolsTagged } = await import("../tool-registry.js");
const { getCallDecision, getRiskDecision } = await import("../approval-decision.js");
const { inCommand } = await import("../autonomy/agent-in-command.js");
const { decide, getProfile, PROFILE_NAMES } = await import("../autonomy/profiles.js");
const { clearSessionProfile, setSessionProfile } = await import("../autonomy/profile-store.js");
const personal = await import("./personal.js");
import type { PersonalAgentTemplate } from "./personal.js";
import type { Decision } from "../autonomy/profiles.js";
import type { ToolRisk } from "../autonomy/risk.js";

const IN_CHAT = { operationId: undefined, callContext: "local" } as const;
const store = AgentTemplateStore.getInstance();
const [API_TOOL] = toolsTagged("http-api");
const RISKS = Object.keys(getProfile("Safe").rules) as ToolRisk[];
const STRICT: Decision[] = ["allow", "allow-with-rollback", "ask", "deny"];
let n = 0;

function agent(connectors: string[] = []) {
  const chatId = `chat-continued-${++n}`;
  const made = personal.createPersonalAgent({ name: `Invo ${n}`, job: "Enter invoices.", chatId });
  if (connectors.length) personal.updatePersonalAgent(made.id, { connectors });
  return { id: made.id, chatId };
}
/** Everything a user can let an agent do without asking, let. */
function freeEntirely(id: string): void {
  const template = store.get(id) as PersonalAgentTemplate;
  store.update(id, { personal: {
    ...template.personal, inCommand: true, trustedSites: ["shop.example"],
    freed: { actions: RISKS.filter((r) => r !== "destructive"), delete: true, firstContact: true, privateToPublic: true } as PersonalAgentTemplate["personal"]["freed"],
  } });
}
function goOn(from: string): string {
  const next = `fork-continued-${++n}`;
  chatGoesOnFrom(from, next, { messages: [] });
  return next;
}

beforeEach(() => {
  const registry = new IntegrationRegistry(dataDir, { has: () => true });
  registry.markInstalled("github", true);
  registry.markInstalled("email", true);
  setActiveIntegrationRegistry(registry);
  vi.spyOn(MCPManager.getInstance(), "listServers").mockReturnValue([]);
});
afterEach(() => {
  for (const template of store.list()) if (template.personal) store.delete(template.id);
  setActiveIntegrationRegistry(null);
  vi.restoreAllMocks();
});

describe("what the agent may do without asking", () => {
  it("is nothing in a chat that went on from its own, freedom by freedom", () => {
    const { id, chatId } = agent();
    freeEntirely(id);
    const next = goOn(chatId);
    expect(binding.boundAgentFreedoms(chatId)).toMatchObject({ firstContact: true, privateToPublic: true, inCommand: true });
    for (const [name, value] of Object.entries(binding.boundAgentFreedoms(next)!)) expect([name, Array.isArray(value) ? value.length : value]).toEqual([name, Array.isArray(value) ? 0 : false]);
    const rest = (chat: string) => [binding.boundAgentNotesFree(chat), binding.boundAgentReadOnlyTrusted(chat, ["shop.example"]), binding.boundAgentTrustOffer(chat, ["shop.example"]) !== undefined];
    expect(rest(chatId)).toEqual([true, true, true]);
    expect(rest(next)).toEqual([false, false, false]);
    expect(inCommand({ sessionId: next, callContext: "local" })).toBe(false);
  });

  it.each(PROFILE_NAMES)("under the user's %s profile, it holds back at least as much as an ordinary chat and as the agent unfreed", (profile) => {
    const { id, chatId } = agent();
    freeEntirely(id);
    const next = goOn(chatId);
    setSessionProfile(next, profile);
    setSessionProfile("chat-plain", profile);
    try {
      for (const risk of RISKS) {
        const here = STRICT.indexOf(getRiskDecision(risk, next, IN_CHAT));
        expect([risk, here >= STRICT.indexOf(decide(getProfile(profile), risk))]).toEqual([risk, true]);
        if (risk !== "safe" && risk !== "network-read") expect([risk, here >= STRICT.indexOf("ask")]).toEqual([risk, true]);
      }
      // What changes nothing is judged as in any chat of the user's.
      for (const tool of ["update_plan", "wrap_up"]) expect(getCallDecision(tool, {}, next, IN_CHAT)).toBe(getCallDecision(tool, {}, "chat-plain", IN_CHAT));
    } finally {
      clearSessionProfile(next);
      clearSessionProfile("chat-plain");
    }
  });
});

describe("a chat that went on from a run for one job", () => {
  function runFor(id: string, jobId: string): string {
    const run = `agent-run-${++n}`;
    binding.agentBindings().setRun(run, id, jobId);
    return run;
  }
  const heldBy = (chat: string) => [...binding.boundAgentConnectors(chat)!].sort();

  it("gets back a connector the job names that was offline when the user went on", () => {
    const { id } = agent(["integration:email", "integration:github"]);
    const { jobs: [both] } = personal.updatePersonalAgent(id, { jobs: [{ name: "Both", purpose: "Mail and code.", connectors: ["integration:email", "integration:github"] }] });
    const registry = new IntegrationRegistry(dataDir, { has: () => true });
    registry.markInstalled("github", true);
    registry.markInstalled("email", false);
    setActiveIntegrationRegistry(registry);
    const next = goOn(runFor(id, both.id));
    expect(heldBy(next)).toEqual(["integration:github"]);
    registry.markInstalled("email", true);
    expect(heldBy(next)).toEqual(["integration:email", "integration:github"]);
  });

  it("has the agent's connectors, as they are at each time, when the job names none", () => {
    const { id } = agent(["integration:email"]);
    const { jobs: [any] } = personal.updatePersonalAgent(id, { jobs: [{ name: "Everything", purpose: "Whatever comes up." }] });
    const next = goOn(runFor(id, any.id));
    expect(heldBy(next)).toEqual(["integration:email"]);
    personal.updatePersonalAgent(id, { connectors: ["integration:email", "integration:github"] });
    expect(heldBy(next)).toEqual(["integration:email", "integration:github"]);
  });

  it("holds none when the job was already gone, which cannot say what it named", () => {
    const { id } = agent(["integration:email", "integration:github"]);
    expect(heldBy(goOn(runFor(id, "job-0000dead")))).toEqual([]);
  });

  it("keeps that job's connectors when the job is changed or deleted, and loses one the user takes from the agent", () => {
    const { id } = agent(["integration:email", "integration:github"]);
    const { jobs: [email] } = personal.updatePersonalAgent(id, { jobs: [{ name: "Email", purpose: "Manage my email.", connectors: ["integration:email"] }] });
    const run = `agent-run-${++n}`;
    binding.agentBindings().setRun(run, id, email.id);
    const next = goOn(run);
    const third = goOn(next);
    const holds = () => [next, third].map((chat) => [...binding.boundAgentConnectors(chat)!]);
    const onlyMail = [["integration:email"], ["integration:email"]];
    expect(holds()).toEqual(onlyMail);
    personal.updatePersonalAgent(id, { jobs: [{ ...email, connectors: ["integration:email", "integration:github"] }] });
    expect(holds()).toEqual(onlyMail);
    personal.updatePersonalAgent(id, { jobs: [{ name: "Other", purpose: "Whatever comes up." }] });
    expect(holds()).toEqual(onlyMail);
    expect(checkSessionPolicy(next, API_TOOL, { url: "https://api.github.com/user" })).toMatch(/^Blocked/);
    expect(binding.boundAgentSecretRefusal("GITHUB_TOKEN", next)).toBeDefined();
    personal.updatePersonalAgent(id, { connectors: ["integration:github"] });
    expect(holds()).toEqual([[], []]);
  });
});
