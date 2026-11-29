// An inbox item that belongs to one of the user's personal agents says which
// agent it is from: a draft the agent's run parked for approval, and the
// report of a finished job. Every other item carries no sender.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-inbox-from-"));

const { AgentTemplateStore } = await import("../agent-store/index.js");
const { agentBindings } = await import("../session/agent-binding.js");
const personal = await import("../agents/personal.js");
const { inboxStore, listInbox, postToInbox, toInboxView } = await import("./index.js");
const { inboxApprovalRequest } = await import("./approvals.js");
const { inboxJobResult } = await import("./producers.js");

const store = AgentTemplateStore.getInstance();
let agentId = "";
let jobId = "";
const CHAT = "chat-steve-inbox";
const RUN = "agent-run-steve-inbox";

beforeEach(() => {
  const agent = personal.createPersonalAgent({ name: "Steve", job: "Manage my email.", chatId: CHAT, icon: "📬" });
  const updated = personal.updatePersonalAgent(agent.id, { jobs: [{ id: agent.jobs[0].id, name: "Email", purpose: "Manage my email." }] });
  agentId = updated.id;
  jobId = updated.jobs[0].id;
  agentBindings().setRun(RUN, agentId, jobId);
});

afterEach(() => {
  for (const item of inboxStore().list()) inboxStore().dismiss(item.id);
  for (const template of store.list()) if (template.personal) store.delete(template.id);
});

const send = (sessionId: string) => ({
  toolName: "email_send", args: { to: "supplier@example.com", subject: "Re: order", body: "Confirmed." },
  callContext: "delegated" as const, reason: "Sending mail needs your yes.", jobLabel: "Background task: Run your job", sessionId,
});

describe("a draft a personal agent's run parked", () => {
  it("leads with the agent and the job, and carries who it is from", () => {
    const item = inboxApprovalRequest(send(RUN))!;
    expect(item.title).toBe("Steve · Email wants to run email_send");
    expect(item.from).toEqual({ agentId, name: "Steve", icon: "📬", job: "Email" });
    expect(item.body).toContain("To: supplier@example.com");
  });

  it("from the agent's chat, where no one job is running, names the agent alone", () => {
    const item = inboxApprovalRequest(send(CHAT))!;
    expect(item.title).toBe("Steve wants to run email_send");
    expect(item.from).toEqual({ agentId, name: "Steve", icon: "📬" });
  });

  it("is listed with its sender, so a screen can show and filter by it", () => {
    inboxApprovalRequest(send(RUN));
    postToInbox({ kind: "notice", title: "An ordinary notice", body: "", needsYou: false });
    const { items } = listInbox();
    expect(items.filter((i) => i.from?.agentId === agentId).map((i) => i.title)).toEqual(["Steve · Email wants to run email_send"]);
    expect(items.find((i) => i.title === "An ordinary notice")!.from).toBeUndefined();
  });
});

describe("what a parked email shows", () => {
  it("the subject, and the message as it will read, line breaks kept, never as escaped code", () => {
    const item = inboxApprovalRequest({ ...send(RUN), args: { to: "jenny@example.com", subject: "Good night", body: "Hey babe,\n\nSleep well.\n\nLove, Peter" } })!;
    expect(item.body).toContain("To: jenny@example.com");
    expect(item.body).toContain("Subject: Good night");
    expect(item.body).toContain("Message:\nHey babe,\n\nSleep well.\n\nLove, Peter\n");
    expect(item.body).not.toContain("\\n");
    expect(item.body).not.toContain("Other arguments");
  });
});

describe("any other run's parked call", () => {
  it("is named by what the run was doing, with no sender", () => {
    const item = inboxApprovalRequest(send("agent-some-other-run"))!;
    expect(item.title).toBe("Background task: Run your job wants to run email_send");
    expect(item.from).toBeUndefined();
  });
});

describe("a finished job's report", () => {
  it("that links to the agent's chat carries the agent", () => {
    inboxJobResult({ label: "Steve · Email", outcome: "completed", summary: "3 mails read.", key: "agent-run:r1", link: { agentId: "r1", sessionId: CHAT } });
    const item = listInbox().items.find((i) => i.title === "Steve · Email finished")!;
    expect(item.from).toEqual({ agentId, name: "Steve", icon: "📬" });
  });

  it("of an agent that has since been deleted carries no sender, and is still shown", () => {
    store.delete(agentId);
    inboxJobResult({ label: "Steve · Email", outcome: "completed", summary: "3 mails read.", key: "agent-run:r2", link: { sessionId: CHAT } });
    const item = listInbox().items.find((i) => i.title === "Steve · Email finished")!;
    expect(item.from).toBeUndefined();
  });
});

describe("the sender never comes from a caller's say-so alone", () => {
  it("a producer may name it, and the stored record keeps it through to the view", () => {
    const posted = postToInbox({ kind: "notice", title: "From Dotty", body: "", needsYou: false, from: { agentId: "tpl-dotty", name: "Dotty" } })!;
    expect(toInboxView(inboxStore().get(posted.id)!).from).toEqual({ agentId: "tpl-dotty", name: "Dotty" });
  });
});
