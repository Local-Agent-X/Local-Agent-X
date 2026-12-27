// Drafts an agent was set free to make itself stop waiting: freeing a kind of
// action closes the agent's open inbox drafts of that kind (never runs them),
// and leaves every other draft, and every other agent's, as it was. The run
// is then told what it may do itself and that a closed draft never happened.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-freed-drafts-"));
vi.mock("../cron/agent-jobs.js", () => ({ syncAgentJobSchedules: async () => {} }));

const { AgentTemplateStore } = await import("../agent-store/index.js");
const { agentBindings } = await import("../session/agent-binding.js");
const { inboxStore } = await import("../inbox/index.js");
const { inboxApprovalRequest } = await import("../inbox/approvals.js");
const personal = await import("./personal.js");
const { savePersonalAgentChange } = await import("./personal-agent-save.js");
const { personalRunPrompt } = await import("./personal-runs.js");

const store = AgentTemplateStore.getInstance();
const RUN = "agent-run-rita-1";
const OTHER_RUN = "agent-run-ivo-1";
let rita = "";
let job = "";
let ivo = "";

const park = (sessionId: string, toolName: string, args: Record<string, unknown>) =>
  inboxApprovalRequest({ toolName, args, callContext: "cron", reason: "BLOCKED (unattended)", jobLabel: "job", sessionId })!.id;
const isOpen = (id: string) => !inboxStore().get(id)?.resolvedAt;
const save = (id: string, patch: Record<string, unknown>) => savePersonalAgentChange({ cron: {} as never, broadcast: () => {}, fromPhone: false }, id, patch);

beforeEach(() => {
  const made = personal.createPersonalAgent({ name: "Rita", job: "Run the experiments.", chatId: "chat-rita" });
  rita = made.id;
  job = made.jobs[0].id;
  agentBindings().setRun(RUN, rita, job);
  ivo = personal.createPersonalAgent({ name: "Ivo", job: "Enter invoices.", chatId: "chat-ivo" }).id;
  agentBindings().setRun(OTHER_RUN, ivo, personal.listPersonalAgents().find((a) => a.id === ivo)!.jobs[0].id);
});

afterEach(() => {
  for (const template of store.list()) if (template.personal) store.delete(template.id);
  for (const item of inboxStore().list()) inboxStore().dismiss(item.id);
});

describe("freeing a kind of action", () => {
  it("closes the agent's open drafts of that kind, and only those", async () => {
    const write = park(RUN, "write", { path: "draft_001.py", content: "x" });
    const send = park(RUN, "email_send", { to: "a@b.c", body: "hi" });
    const othersWrite = park(OTHER_RUN, "write", { path: "inv.md", content: "y" });
    await save(rita, { jobs: [{ id: job, name: "Run the experiments.", purpose: "Run the experiments.", freed: { actions: ["workspace-write", "shell"] } }] });
    expect(isOpen(write)).toBe(false);
    expect(inboxStore().get(write)?.resolution).toBeUndefined();
    expect(isOpen(send)).toBe(true);
    expect(isOpen(othersWrite)).toBe(true);
  });

  it("a change that frees nothing closes nothing", async () => {
    const write = park(RUN, "write", { path: "a.md", content: "x" });
    await save(rita, { instructions: "Be brief." });
    expect(isOpen(write)).toBe(true);
  });
});

describe("what a freed run is told", () => {
  it("names what it does itself and that a closed draft never happened; an agent freed for nothing hears no such line", async () => {
    const before = personalRunPrompt(store.get(rita) as never, personal.listPersonalAgents().find((a) => a.id === rita)!.jobs[0] as never);
    expect(before).not.toContain("set you free");
    await save(rita, { jobs: [{ id: job, name: "Run the experiments.", purpose: "Run the experiments.", freed: { actions: ["workspace-write", "shell"] } }] });
    const after = personalRunPrompt(store.get(rita) as never, store.get(rita)!.personal!.jobs[0] as never);
    expect(after).toContain("set you free to write and edit files, run commands without asking");
    expect(after).toContain("make it again now, and never wait on the inbox");
  });
});

describe("putting an agent in command", () => {
  it("closes its open drafts of every kind, leaves another agent's, and tells its runs it is in command", async () => {
    const write = park(RUN, "write", { path: "draft_001.py", content: "x" });
    const send = park(RUN, "email_send", { to: "a@b.c", body: "hi" });
    const othersWrite = park(OTHER_RUN, "write", { path: "inv.md", content: "y" });
    await save(rita, { inCommand: true });
    expect(isOpen(write)).toBe(false);
    expect(isOpen(send)).toBe(false);
    expect(isOpen(othersWrite)).toBe(true);
    expect(store.get(rita)!.personal!.inCommand).toBe(true);
    const told = personalRunPrompt(store.get(rita) as never, store.get(rita)!.personal!.jobs[0] as never);
    expect(told).toContain("The user has put you in command");
    expect(told).toContain("Only paying waits for their approval");
  });
});
