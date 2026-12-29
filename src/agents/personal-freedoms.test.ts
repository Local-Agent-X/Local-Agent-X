// Setting a personal agent free. Every agent starts asking before anything
// that sends, changes, writes or deletes; the user frees kinds of action for
// the whole agent or for one job's runs. Asked through the real decision
// functions every gate reads (approval-decision.ts), with the real agent store
// behind the binding. Three things are their own yes and are never part of
// "kinds of action": deleting, first contact, private content. A session that
// is no personal agent's is untouched by any of it.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** Only the session is known. */
const NO_WORK = { operationId: undefined, callContext: undefined };

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-agent-free-"));

const { AgentTemplateStore } = await import("../agent-store/index.js");
const { agentBindings, boundAgentFreedoms } = await import("../session/agent-binding.js");
const personal = await import("./personal.js");
const { getRiskDecision, getToolDecision } = await import("../approval-decision.js");
const { FREEABLE_ACTIONS } = await import("./types.js");

const store = AgentTemplateStore.getInstance();
const CHAT = "chat-steve-free";
const EMAIL_RUN = "agent-run-steve-free-email";
const TRAVEL_RUN = "agent-run-steve-free-travel";
let agentId = "";
let emailJob = "";
let travelJob = "";

function jobs(freedEmail?: string[]) {
  return [
    { id: emailJob || undefined, name: "Email", purpose: "Manage my email.", ...(freedEmail ? { freed: { actions: freedEmail } } : {}) },
    { id: travelJob || undefined, name: "Travel", purpose: "Book and track my travel." },
  ];
}

beforeEach(() => {
  emailJob = "";
  travelJob = "";
  const agent = personal.createPersonalAgent({ name: "Steve", job: "Manage my email.", chatId: CHAT });
  const updated = personal.updatePersonalAgent(agent.id, { jobs: jobs() });
  agentId = updated.id;
  [emailJob, travelJob] = updated.jobs.map((job) => job.id);
  agentBindings().setRun(EMAIL_RUN, agentId, emailJob);
  agentBindings().setRun(TRAVEL_RUN, agentId, travelJob);
});

afterEach(() => {
  for (const template of store.list()) if (template.personal) store.delete(template.id);
});

describe("an agent the user has not set free", () => {
  it("asks before everything that sends, changes, writes, publishes or deletes, in its chat and in a run", () => {
    for (const sid of [CHAT, EMAIL_RUN]) {
      for (const risk of [...FREEABLE_ACTIONS, "destructive", "shell", "secrets", "money"] as const) {
        expect(getRiskDecision(risk, sid, NO_WORK), `${sid} ${risk}`).toBe("ask");
      }
      expect(getRiskDecision("safe", sid, NO_WORK)).toBe("allow");
      expect(getRiskDecision("network-read", sid, NO_WORK)).toBe("allow");
    }
    expect(getToolDecision("email_send", EMAIL_RUN, NO_WORK)).toBe("ask");
  });
});

describe("a kind of action freed for the whole agent", () => {
  it("runs without asking in its chat and in every job, and frees nothing else", () => {
    personal.updatePersonalAgent(agentId, { freed: { actions: ["external-comms"] } });
    for (const sid of [CHAT, EMAIL_RUN, TRAVEL_RUN]) {
      expect(getToolDecision("email_send", sid, NO_WORK), sid).toBe("allow");
      expect(getRiskDecision("network-write", sid, NO_WORK), sid).toBe("ask");
      expect(getRiskDecision("publish", sid, NO_WORK), sid).toBe("ask");
      expect(getRiskDecision("destructive", sid, NO_WORK), sid).toBe("ask");
    }
    // Sending freely is not first contact, and not private content.
    expect(boundAgentFreedoms(CHAT)).toEqual({ risks: ["external-comms"], firstContact: false, privateToPublic: false });
  });
});

describe("a kind of action freed for one job", () => {
  it("runs without asking in that job's own runs only: not in the chat, not in another job", () => {
    personal.updatePersonalAgent(agentId, { jobs: jobs(["external-comms"]) });
    expect(getToolDecision("email_send", EMAIL_RUN, NO_WORK)).toBe("allow");
    expect(getToolDecision("email_send", TRAVEL_RUN, NO_WORK)).toBe("ask");
    expect(getToolDecision("email_send", CHAT, NO_WORK)).toBe("ask");
  });

  it("is dropped by a save of the jobs that does not carry it, back to asking", () => {
    personal.updatePersonalAgent(agentId, { jobs: jobs(["external-comms"]) });
    personal.updatePersonalAgent(agentId, { jobs: jobs() });
    expect(getToolDecision("email_send", EMAIL_RUN, NO_WORK)).toBe("ask");
  });
});

describe("running commands, freed for one job (owner decision 2026-12-19)", () => {
  it("runs that job's commands without asking, and nothing else is freed with it", () => {
    personal.updatePersonalAgent(agentId, { jobs: jobs(["shell"]) });
    expect(getRiskDecision("shell", EMAIL_RUN, NO_WORK)).toBe("allow");
    expect(getRiskDecision("shell", TRAVEL_RUN, NO_WORK)).toBe("ask");
    expect(getRiskDecision("shell", CHAT, NO_WORK)).toBe("ask");
    expect(getRiskDecision("destructive", EMAIL_RUN, NO_WORK)).toBe("ask");
    expect(getRiskDecision("money", EMAIL_RUN, NO_WORK)).toBe("ask");
  });
});

describe("the switches that are each their own yes", () => {
  it("deleting is freed by its own switch, never by a kind of action", () => {
    personal.updatePersonalAgent(agentId, { freed: { actions: [...FREEABLE_ACTIONS] } });
    expect(getRiskDecision("destructive", CHAT, NO_WORK)).toBe("ask");
    personal.updatePersonalAgent(agentId, { freed: { actions: [], delete: true } });
    expect(getRiskDecision("destructive", CHAT, NO_WORK)).toBe("allow");
    expect(getRiskDecision("external-comms", CHAT, NO_WORK)).toBe("ask");
  });

  it("first contact and private content are on only when the user turned each on", () => {
    personal.updatePersonalAgent(agentId, { freed: { actions: [...FREEABLE_ACTIONS], delete: true } });
    expect(boundAgentFreedoms(CHAT)).toMatchObject({ firstContact: false, privateToPublic: false });
    personal.updatePersonalAgent(agentId, { freed: { firstContact: true } });
    expect(boundAgentFreedoms(CHAT)).toEqual({ risks: [], firstContact: true, privateToPublic: false });
    personal.updatePersonalAgent(agentId, { freed: { privateToPublic: true } });
    expect(boundAgentFreedoms(EMAIL_RUN)).toEqual({ risks: [], firstContact: false, privateToPublic: true });
  });
});

describe("what cannot be freed", () => {
  it.each(["secrets", "money", "destructive", "safe", "anything"])("%s is not a kind of action the user can tick", (risk) => {
    expect(() => personal.updatePersonalAgent(agentId, { freed: { actions: [risk] } })).toThrow(/can be set free for/);
    expect(() => personal.updatePersonalAgent(agentId, { jobs: jobs([risk]) })).toThrow(/can be set free for/);
  });

  it("a switch is on or off, nothing else", () => {
    expect(() => personal.updatePersonalAgent(agentId, { freed: { delete: "yes" } })).toThrow(/on or off/);
    expect(() => personal.updatePersonalAgent(agentId, { freed: ["external-comms"] })).toThrow(/must be an object/);
  });

  it("a job carries kinds of action only: a switch written on a job is not kept", () => {
    const updated = personal.updatePersonalAgent(agentId, { jobs: [{ ...jobs()[0], freed: { actions: [], delete: true, firstContact: true } }, jobs()[1]] });
    expect(updated.jobs[0].freed).toEqual({ actions: [] });
    expect(getRiskDecision("destructive", EMAIL_RUN, NO_WORK)).toBe("ask");
    expect(boundAgentFreedoms(EMAIL_RUN)!.firstContact).toBe(false);
  });
});

describe("every other session", () => {
  it("has no personal-agent freedoms, and is decided by its own profile as before", () => {
    personal.updatePersonalAgent(agentId, { freed: { actions: [...FREEABLE_ACTIONS], delete: true, firstContact: true, privateToPublic: true } });
    expect(boundAgentFreedoms("chat-somebody-else")).toBeUndefined();
    expect(boundAgentFreedoms(undefined)).toBeUndefined();
  });

  it("an agent that was deleted is free to do nothing", () => {
    personal.updatePersonalAgent(agentId, { freed: { actions: ["external-comms"] } });
    agentBindings().set("chat-orphan-free", "tpl-gone");
    expect(boundAgentFreedoms("chat-orphan-free")).toEqual({ risks: [], firstContact: false, privateToPublic: false });
    expect(getToolDecision("email_send", "chat-orphan-free", NO_WORK)).toBe("ask");
  });
});
