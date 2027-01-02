// agent_change (personal-change-tool.ts): the main chat changes a personal
// agent only on the user's yes, and no agent changes an agent.
import { ownerYes } from "../tool-execution/owner-yes.test-helper.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-agent-change-"));
const workspace = mkdtempSync(join(tmpdir(), "lax-agent-change-ws-"));
process.env.LAX_WORKSPACE = workspace;

const asked: Array<{ context: string }> = [];
let answer = true;
let whileAsked = async (): Promise<void> => {};
vi.mock("../approval-manager.js", () => ({
  getApprovalManager: () => ({
    requestApprovalDetailed: async (opts: { context: string }) => { asked.push(opts); await whileAsked(); return { approved: answer }; },
  }),
}));
const broadcastAll = vi.fn();
vi.mock("../chat-ws/index.js", () => ({ broadcastAll }));

const { AgentTemplateStore } = await import("../agent-store/index.js");
const { CronService } = await import("../cron/cron-service.js");
const { agentJobMissions } = await import("../cron/agent-jobs.js");
const { createPersonalAgent } = await import("./personal.js");
const { createCronTools } = await import("../cron/tools.js");
const { savePersonalAgentChange } = await import("./personal-agent-save.js");
const { createAgentChangeTool } = await import("./personal-change-tool.js");
const { avatarVersionOf } = await import("./personal-avatar.js");
const sharp = (await import("sharp")).default;
const { mkdirSync, writeFileSync } = await import("node:fs");
// A picture as generate_image saves it, in the workspace's images/ folder, and one outside it.
mkdirSync(join(workspace, "images"), { recursive: true });
const portrait = await sharp({ create: { width: 600, height: 800, channels: 3, background: { r: 200, g: 150, b: 90 } } }).png().toBuffer();
writeFileSync(join(workspace, "images", "invo-headshot.png"), portrait);
writeFileSync(join(workspace, "secret.png"), portrait);

const store = AgentTemplateStore.getInstance();
const cron = new CronService(mkdtempSync(join(tmpdir(), "lax-agent-change-cron-")));
cron.updateSettings({ enabled: false });
const tool = createAgentChangeTool(cron);
const inChat = { _sessionId: "chat-main", _onEvent: () => {}, _toolCallId: "call-1", _callContext: "local" };

let invoId = "";
beforeEach(() => {
  asked.length = 0;
  answer = true;
  whileAsked = async () => {};
  broadcastAll.mockClear();
  invoId = createPersonalAgent({ name: "Invo", job: "Enter invoices into Thrive.", chatId: "chat-invo" }, store).id;
});
afterEach(() => { for (const template of store.list()) if (template.personal) store.delete(template.id); });

const change = { agent: "Invo", add_capabilities: ["office"], add_jobs: [{ name: "Purchase orders", purpose: "Enter POs.", schedule: "0 8 * * *" }] };

describe("agent_change", () => {
  it("with only the agent, shows its jobs and what it could be given, and asks nothing", async () => {
    const r = await tool.execute({ agent: "invo", ...inChat });
    expect(r.content).toContain("Enter invoices into Thrive.");
    expect(r.content).toContain("office: Office documents");
    expect(r.content).toContain("shell: Run commands on this computer");
    expect(asked).toHaveLength(0);
  });

  it("asks on a card naming every change, and applies them on yes", async () => {
    const r = await tool.execute({ ...change, ...inChat });
    expect(asked).toHaveLength(1);
    expect(asked[0].context).toContain("Give it: Office documents");
    expect(asked[0].context).toContain("New job: Purchase orders: Enter POs. (runs 0 8 * * *)");
    expect(r.content).toContain("Changed Invo");
    const invo = store.get(invoId)!;
    expect(invo.allowedTools).toContain("spreadsheet");
    expect(invo.personal!.jobs.map((job) => job.name)).toContain("Purchase orders");
    expect(agentJobMissions(cron, invoId)).toHaveLength(1);
    expect(broadcastAll).toHaveBeenCalled();
  });

  it("changes nothing when the user says no", async () => {
    answer = false;
    const r = await tool.execute({ ...change, ...inChat });
    expect(r.content).toContain("said no");
    expect(store.get(invoId)!.allowedTools).not.toContain("spreadsheet");
    expect(broadcastAll).not.toHaveBeenCalled();
  });

  it("with nobody watching, waits for the user in the inbox instead; their Approve there applies it", async () => {
    const parked = await tool.execute({ ...change, _sessionId: "chat-main", _callContext: "cron" });
    expect(parked.metadata?.needsUser).toBeTruthy();
    expect(store.get(invoId)!.allowedTools).not.toContain("spreadsheet");
    await tool.execute({ ...change, _sessionId: "chat-main", _callContext: "cron", _userGrant: ownerYes(["tool-card"]) });
    expect(store.get(invoId)!.allowedTools).toContain("spreadsheet");
    expect(asked).toHaveLength(0);
  });

  it("is refused in a personal agent's own chat: no agent changes an agent", async () => {
    const r = await tool.execute({ ...change, ...inChat, _sessionId: "chat-invo" });
    expect(r.content).toContain("An agent cannot change an agent");
    expect(asked).toHaveLength(0);
  });

  it("names what is wrong: an unknown agent, capability or job", async () => {
    expect((await tool.execute({ agent: "Nobody", ...inChat })).content).toContain('No personal agent named "Nobody"');
    expect((await tool.execute({ agent: "Invo", add_capabilities: ["root"], ...inChat })).content).toContain("Not capabilities: root");
    expect((await tool.execute({ agent: "Invo", remove_jobs: ["Travel"], ...inChat })).content).toContain("Invo has no job named travel");
    expect(asked).toHaveLength(0);
  });
});

describe("agent_change resumes a paused job", () => {
  const resume = { agent: "Invo", resume_jobs: ["Mail"] };
  const mail = () => store.get(invoId)!.personal!.jobs.find((job) => job.name === "Mail")!;
  const save = (patch: object) => savePersonalAgentChange({ cron, broadcast: () => {}, fromPhone: false }, invoId, patch);
  beforeEach(() => save({ jobs: [{ name: "Mail", purpose: "Sort mail.", schedule: "30m", paused: true }] }));
  const isOn = () => [mail().paused === true, agentJobMissions(cron, invoId)[0].enabled];

  it("on the user's yes to a card naming it, and not before; the toggle sends the chat here", async () => {
    const [mission] = agentJobMissions(cron, invoId);
    const toggled = await createCronTools(cron).find((t) => t.name === "mission_schedule_toggle")!.execute({ id: mission.id });
    expect(toggled.status).toBe("blocked");
    expect(toggled.content).toContain(`agent_change with agent: "${invoId}" and resume_jobs: ["${mail().id}"]`);
    expect((await tool.execute({ agent: "Invo", ...inChat })).content).toContain("Mail: Sort mail. (runs 30m) [paused");
    answer = false;
    await tool.execute({ ...resume, ...inChat, _userMessage: "resume Invo's mail job" });
    expect(asked[0].context).toContain("Resume job: Mail: Sort mail. (runs 30m)");
    expect(isOn()).toEqual([true, false]);
    answer = true;
    await tool.execute({ agent: invoId, resume_jobs: [mail().id], ...inChat });
    expect(asked).toHaveLength(2);
    expect(isOn()).toEqual([false, true]);
    expect((await tool.execute({ ...resume, ...inChat })).content).toContain('job "Mail" is not paused');
    expect((await tool.execute({ agent: "Invo", resume_jobs: ["Travel"], ...inChat })).content).toContain("no job named Travel");
  });

  it("in the inbox with nobody watching, and unasked for an Agent in Command", async () => {
    const away = { ...resume, _sessionId: "chat-main", _callContext: "cron" };
    expect((await tool.execute(away)).metadata?.needsUser).toBeTruthy();
    expect(isOn()).toEqual([true, false]);
    await tool.execute({ ...away, _userGrant: ownerYes(["tool-card"]) });
    expect(isOn()).toEqual([false, true]);
    await save({ jobs: [{ ...mail(), paused: true }] });
    await tool.execute({ ...away, _commandGrant: "Invo" });
    expect(isOn()).toEqual([false, true]);
    expect(asked).toHaveLength(0);
  });

  it("also one paused on its schedule only", async () => {
    await save({ jobs: [{ ...mail(), paused: false }] });
    cron.toggle(agentJobMissions(cron, invoId)[0].id); // nobody told the record
    await tool.execute({ ...resume, ...inChat });
    expect(isOn()).toEqual([false, true]);
  });

  it.each([["resuming another", { agent: "Invo", resume_jobs: ["Mail"] }], ["any other change", { agent: "Invo", add_capabilities: ["office"] }]])("and %s does not turn on one the card did not name", async (_what, args) => {
    await save({ jobs: [mail(), { name: "Trips", purpose: "Watch trips.", schedule: "1h" }] });
    const trips = () => agentJobMissions(cron, invoId).find((mission) => mission.name.includes("Trips"))!;
    cron.toggle(trips().id); // nobody told the record
    await tool.execute({ ...args, ...inChat });
    expect(asked[0].context).not.toContain("Trips");
    expect(trips().enabled).toBe(false);
    expect(store.get(invoId)!.personal!.jobs.find((job) => job.name === "Trips")!.paused).toBe(true);
  });

  it("and a yes that comes after the agent was changed changes nothing", async () => {
    whileAsked = async () => { await new Promise((resolve) => setTimeout(resolve, 5)); await save({ jobs: [{ ...mail(), purpose: "Sort mail and file it." }] }); };
    const r = await tool.execute({ ...resume, ...inChat });
    expect(r.content).toContain("nothing was saved");
    expect(mail()).toMatchObject({ purpose: "Sort mail and file it.", paused: true });
  });
});

describe("agent_change sets a picture the chat made", () => {
  it("names it on the card, and sets it as the agent's face on yes", async () => {
    const r = await tool.execute({ agent: "Invo", picture: "images/invo-headshot.png", ...inChat });
    expect(asked).toHaveLength(1);
    expect(asked[0].context).toContain("Set its picture: invo-headshot.png");
    expect(r.content).toContain("Changed Invo");
    expect(avatarVersionOf(invoId)).toMatch(/^[0-9a-f]{12}$/);
    expect(broadcastAll).toHaveBeenCalled();
  });

  it("sets nothing when the user says no", async () => {
    answer = false;
    await tool.execute({ agent: "Invo", picture: "invo-headshot.png", ...inChat });
    expect(avatarVersionOf(invoId)).toBeUndefined();
  });

  it("reads only a picture in the workspace's images/ folder, by its file name", async () => {
    for (const picture of ["../secret.png", "images/../secret.png", join(workspace, "secret.png"), "C:/Windows/win.ini", "images/missing.png", "images/notes.txt"]) {
      const r = await tool.execute({ agent: "Invo", picture, ...inChat });
      expect(r.content, picture).toContain("images/ folder");
    }
    expect(asked).toHaveLength(0);
    expect(avatarVersionOf(invoId)).toBeUndefined();
  });
});
