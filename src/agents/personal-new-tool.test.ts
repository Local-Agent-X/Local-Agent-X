// agent_new (personal-new-tool.ts): the main chat makes a personal agent the
// user described, with the capabilities its job needs, only on the user's yes;
// no agent makes an agent.
import { ownerYes } from "../tool-execution/owner-yes.test-helper.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-agent-new-"));

const asked: Array<{ context: string }> = [];
let answer = true;
vi.mock("../approval-manager.js", () => ({
  getApprovalManager: () => ({
    requestApprovalDetailed: async (opts: { context: string }) => { asked.push(opts); return { approved: answer }; },
  }),
}));
const broadcastAll = vi.fn();
vi.mock("../chat-ws/index.js", () => ({ broadcastAll }));

const { AgentTemplateStore } = await import("../agent-store/index.js");
const { CronService } = await import("../cron/cron-service.js");
const { agentJobMissions } = await import("../cron/agent-jobs.js");
const { agentBindings } = await import("../session/agent-binding.js");
const { createPersonalAgent, isPersonalAgent } = await import("./personal.js");
const { createAgentNewTool, setStandingChatSaver } = await import("./personal-new-tool.js");

const store = AgentTemplateStore.getInstance();
const cron = new CronService(mkdtempSync(join(tmpdir(), "lax-agent-new-cron-")));
cron.updateSettings({ enabled: false });
const suggest = vi.fn(async () => [{ id: "files-write", sensitive: false }, { id: "shell", sensitive: true }]);
const tool = createAgentNewTool(cron, suggest);
const inChat = { _sessionId: "chat-main", _onEvent: () => {}, _toolCallId: "call-1", _callContext: "local" };
const saved: Array<{ chatId: string; title: string }> = [];

const personal = () => store.list().filter(isPersonalAgent);
const rita = { name: "Rita", job: "Keep running the time-signal experiments and write up each result.", schedule: "1h", capabilities: ["files-write", "shell"] };

beforeEach(() => {
  asked.length = 0;
  saved.length = 0;
  answer = true;
  broadcastAll.mockClear();
  suggest.mockClear();
  setStandingChatSaver(async (chatId, title) => { saved.push({ chatId, title }); });
});
afterEach(() => { for (const template of store.list()) if (template.personal) store.delete(template.id); });

describe("agent_new", () => {
  it("asks on a card naming the agent, its schedule and every capability, and on yes makes it on the Agents page with its own chat", async () => {
    const r = await tool.execute({ ...rita, ...inChat });
    expect(asked).toHaveLength(1);
    expect(asked[0].context).toContain("Name: Rita");
    expect(asked[0].context).toContain("Runs on its own: 1h");
    expect(asked[0].context).toContain("Give it: Run commands on this computer (this one reaches past its other limits)");
    expect(r.content).toContain("Made Rita");
    const [made] = personal();
    expect(made.name).toBe("Rita");
    expect(made.allowedTools).toEqual(expect.arrayContaining(["write", "bash", "web_search"]));
    expect(made.personal.jobs[0].schedule).toBe("1h");
    expect(agentJobMissions(cron, made.id)).toHaveLength(1);
    expect(saved).toEqual([{ chatId: made.personal.chatId, title: "Rita" }]);
    expect(agentBindings().get(made.personal.chatId!)?.agentId).toBe(made.id);
    expect(broadcastAll).toHaveBeenCalledWith(expect.objectContaining({ type: "chat_list_changed" }));
  });

  it("the same yes sets its scheduled job free to write files and run commands, each on the card, and frees the agent for nothing else", async () => {
    await tool.execute({ ...rita, ...inChat });
    expect(asked[0].context).toContain("Its job may write and edit files without asking each time");
    expect(asked[0].context).toContain("Its job may run commands on this computer without asking each time");
    const [made] = personal();
    const job = made.personal.jobs[0];
    expect(job.freed?.actions).toEqual(["workspace-write", "shell"]);
    expect(made.personal.freed?.actions ?? []).toEqual([]);
  });

  it("frees nothing for an agent with no schedule, or for what its capabilities do not carry", async () => {
    await tool.execute({ ...rita, schedule: undefined, ...inChat });
    expect(asked[0].context).not.toContain("without asking");
    expect(personal()[0].personal.jobs[0].freed).toBeUndefined();
    for (const t of store.list()) if (t.personal) store.delete(t.id);
    asked.length = 0;
    await tool.execute({ ...rita, capabilities: ["files-read"], ...inChat });
    expect(asked[0].context).not.toContain("without asking");
    expect(personal()[0].personal.jobs[0].freed?.actions ?? []).toEqual([]);
  });

  it("chooses capabilities from the job when none are named, and never ticks a sensitive one for the user", async () => {
    const r = await tool.execute({ name: "Rita", job: rita.job, ...inChat });
    expect(suggest).toHaveBeenCalledWith(rita.job);
    expect(asked[0].context).toContain("Give it: Write and edit files");
    expect(asked[0].context).not.toContain("Run commands");
    expect(r.content).toContain("The job may also need: Run commands on this computer");
    const [made] = personal();
    expect(made.allowedTools).toContain("write");
    expect(made.allowedTools).not.toContain("bash");
  });

  it("makes nothing when the user says no", async () => {
    answer = false;
    const r = await tool.execute({ ...rita, ...inChat });
    expect(r.content).toContain("said no");
    expect(personal()).toHaveLength(0);
    expect(saved).toHaveLength(0);
  });

  it("with nobody watching, waits for the user in the inbox; their Approve there makes it", async () => {
    const parked = await tool.execute({ ...rita, _sessionId: "chat-main", _callContext: "cron" });
    expect(parked.metadata?.needsUser).toBeTruthy();
    expect(personal()).toHaveLength(0);
    await tool.execute({ ...rita, _sessionId: "chat-main", _callContext: "cron", _userGrant: ownerYes(["tool-card"]) });
    expect(personal()).toHaveLength(1);
    expect(asked).toHaveLength(0);
  });

  it("is refused in a personal agent's own chat: no agent makes an agent", async () => {
    createPersonalAgent({ name: "Invo", job: "Enter invoices.", chatId: "chat-invo" }, store);
    const r = await tool.execute({ ...rita, ...inChat, _sessionId: "chat-invo" });
    expect(r.content).toContain("An agent cannot make an agent");
    expect(personal()).toHaveLength(1);
  });

  it("names what is wrong before asking: a missing job, an unknown capability, a bad schedule", async () => {
    expect((await tool.execute({ name: "Rita", ...inChat })).content).toContain("job is required");
    expect((await tool.execute({ ...rita, capabilities: ["root"], ...inChat })).content).toContain("Not capabilities: root");
    expect((await tool.execute({ ...rita, schedule: "whenever", ...inChat })).content).toContain("is not a schedule");
    expect(asked).toHaveLength(0);
  });

  it("takes nothing half-made: a chat that cannot be saved leaves no agent", async () => {
    setStandingChatSaver(async () => { throw new Error("disk full"); });
    await expect(tool.execute({ ...rita, ...inChat })).rejects.toThrow("disk full");
    expect(personal()).toHaveLength(0);
  });
});
