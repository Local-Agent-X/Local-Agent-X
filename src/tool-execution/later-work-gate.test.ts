// Work a chat starts that runs later or by itself never escapes the chat's setting
// unasked: where it would run looser, the call asks, in words that say so. Which
// calls those are is read off the policy rows, and every call here goes through the
// real pipeline.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentTemplateStore } from "../agent-store/index.js";
import { createAgentChangeTool } from "../agents/personal-change-tool.js";
import { createAgentNewTool, setStandingChatSaver } from "../agents/personal-new-tool.js";
import { createLeaveNoteTool } from "../agents/leave-note-tool.js";
import { savePersonalAgentChange } from "../agents/personal-agent-save.js";
import { createPersonalAgent, PersonalAgentError, updatePersonalAgent } from "../agents/personal.js";
import { createAgentTools } from "../agents/tools.js";
import { getApprovalManager } from "../approval-manager.js";
import { _resetChatProfilesForTest, linkChatWorker, setChatChoice } from "../autonomy/chat-profile.js";
import { laterWorkReason } from "../autonomy/later-work.js";
import { AGENT_IN_COMMAND, clearSessionProfile, saveProfileName, setSessionProfile, type SettingsProfileName } from "../autonomy/profile-store.js";
import type { ProfileName } from "../autonomy/profiles.js";
import { getRuntimeConfig } from "../config.js";
import { CronService, type CronJob } from "../cron/cron-service.js";
import { agentJobMissions } from "../cron/agent-jobs.js";
import { ProviderNotConnectedError } from "../agent-request/unattended-provider.js";
import { isHeld, startHeldJobs } from "../cron/held-jobs.js";
import { ProjectStore } from "../agent-store/project-store.js";
import { projectInstructionsSection } from "../context/project-instructions-section.js";
import { setSessionProject } from "../session/project.js";
import { createCronTools } from "../cron/tools.js";
import { SecurityLayer } from "../security/index.js";
import { _setAgentBindingsForTest } from "../session/agent-binding.js";
import { acquireTurn, releaseTurn } from "../session/turn-lock.js";
import { OWNER_TURN, recordTurnStarter } from "../session/turn-starter.js";
import { TOOL_POLICIES } from "../tool-policy/tool-policies.data.js";
import { createHttpRequestTool } from "../tools/http-request.js";
import type { ServerEvent, ToolDefinition } from "../types.js";
import type { CallContext } from "./context.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";
import { laterWorkOf } from "./later-work-gate.js";

/** Every argument that makes a row's work outlast the call. */
const ARGS = { keep_running: true };
const LEAVES = Object.keys(TOOL_POLICIES).filter((name) => laterWorkOf(name, ARGS).length > 0);

describe("which calls start work that runs later or by itself", () => {
  /** Rows that change the app or reach other agents and start no such work, with why. */
  const STARTS_NONE: Record<string, string> = {
    app_permissions: "what an app may do, not work",
    connector_create: "a service it can reach",
    sidebar_restore_chat: "the chat list", sidebar_move_chat: "the chat list",
    setting: "a setting, each with its own gate (protected-setting-gate.ts)",
    restart: "the app starts again", apply_update: "the app's version", skin: "the app's look",
    migrate_agent: "the jobs it brings are switched off; switching one on is mission_schedule_toggle",
    email_setup: "an account", request_sign_in: "a button only the user presses",
    marketplace_install: "a skill, used in a chat's own turns", protocol: "a skill, used in a chat's own turns",
    mcp_add_server: "a server it can call, each call judged in its own chat",
    agent_create: "a role; a run of it works for the chat that spawns it",
    room_add_helper: "a role; a helper's run works for the room's chat",
    figures_check: "workers of this chat", op_submit: "a worker of this chat", op_submit_async: "a worker of this chat", op_submit_batch: "a worker of this chat",
    ask_agent: "a personal agent's only, whose rules are not a chat's",
    agent_team_list: "reads", agent_whoami: "reads", work_note: "a note between agents at work; it starts nobody",
  };
  const REACHES_AGENTS = ["delegation", "agent-ask", "room", "team"];

  it("every row that changes the app, schedules, builds or reaches another agent is one, or is named with why not", () => {
    for (const [name, row] of Object.entries(TOOL_POLICIES)) {
      const candidate = row.changesApp || row.schedulesWork || row.startsBuild || (row.tags ?? []).some((tag) => REACHES_AGENTS.includes(tag));
      const starts = LEAVES.includes(name) || row.leavesWork !== undefined;
      if (!candidate) { expect(starts, name).toBe(false); continue; }
      if (name === "mission_schedule_delete") { expect(starts, name).toBe(false); continue; }
      expect(starts !== name in STARTS_NONE, `${name}: declare leavesWork on its row, or name it in STARTS_NONE with why`).toBe(true);
    }
    for (const name of Object.keys(STARTS_NONE)) expect(TOOL_POLICIES[name], name).toBeDefined();
  });

  it("each is in the table of what an install with no chat's setting does", () => {
    const table = readFileSync(join(process.cwd(), "src/tool-execution/untouched-install.test.ts"), "utf-8");
    for (const name of LEAVES) expect(table, name).toContain(`"${name}": { tool:`);
  });

  it("the ones the review named are among them", () => {
    for (const name of ["mission_schedule_create", "mission_schedule_update", "mission_schedule_toggle", "autopilot_start", "self_edit", "run_build_plan", "build_plan_resume", "process_start"]) expect(LEAVES).toContain(name);
    for (const name of ["agent_new", "agent_change"]) expect(TOOL_POLICIES[name].leavesWork, name).toEqual({ asksItself: true });
  });
});

describe("a call that starts one", () => {
  let dir: string;
  let chat: string;
  let cards: string[];
  let answer: boolean;
  let whileAsked: (() => void) | undefined;
  let n = 0;
  const prev = process.env.LAX_DATA_DIR;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lax-later-work-"));
    process.env.LAX_DATA_DIR = dir;
    AgentTemplateStore._resetForTest();
    _setAgentBindingsForTest(null);
    _resetChatProfilesForTest();
    chat = `chat-later-${++n}`;
    cards = [];
    answer = true;
    whileAsked = undefined;
    acquireTurn(chat, new AbortController());
    recordTurnStarter(chat, OWNER_TURN);
  });
  afterEach(() => {
    releaseTurn(chat);
    _resetChatProfilesForTest();
    _setAgentBindingsForTest(null);
    if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  });

  const under = (app: SettingsProfileName, choice: ProfileName | null): void => { saveProfileName(app, true); setChatChoice(chat, choice); };
  const onEvent = (e: ServerEvent): void => {
    if (e.type !== "approval_requested") return;
    cards.push(e.context);
    whileAsked?.();
    getApprovalManager().resolveApproval(e.approvalId, answer);
  };
  const call = (tool: ToolDefinition, args: Record<string, unknown>, { sessionId = chat, callContext = "local" as CallContext } = {}) => dispatchOne(
    { id: `c-${++n}`, name: tool.name, args },
    { toolMap: new Map([[tool.name, tool]]), security: new SecurityLayer(dir, "workspace"), sessionId, callContext, onEvent },
  );

  function missions(jobs: Array<Partial<CronJob>> = []) {
    const made: string[] = [];
    const cron = {
      list: () => jobs, get: (id: string) => jobs.find((job) => job.id === id) ?? null,
      create: (name: string, schedule: string) => { made.push(name); return { id: "new", name, schedule, enabled: true }; },
      update: (id: string) => { made.push(`update ${id}`); return jobs.find((job) => job.id === id); },
      toggle: (id: string) => { made.push(`toggle ${id}`); return jobs.find((job) => job.id === id); },
    } as unknown as CronService;
    const tools = createCronTools(cron);
    return { made, tool: (name: string) => tools.find((tool) => tool.name === name)! };
  }
  const JOB = { name: "Nightly", schedule: "0 3 * * *", prompt: "email the list", once: true };
  const LATER = "This will run later under your desktop setting, Power, not this chat's Normal.";

  it("a one-time job from a chat on Normal, the app on Power, is made only after a card that says so", async () => {
    under("Power", "Normal");
    const { made, tool } = missions();
    answer = false;
    expect((await call(tool("mission_schedule_create"), JOB)).isError).toBe(true);
    expect([made, cards.length]).toEqual([[], 1]);
    expect(cards[0]).toContain(LATER);
    answer = true; // a no to one call is not asked about again, so another
    await call(tool("mission_schedule_create"), { ...JOB, name: "Weekly" });
    expect([made, cards.length]).toEqual([["Weekly"], 2]);
  });

  it("asks nothing where the job runs no looser than the chat, with a choice or without", async () => {
    for (const [app, choice] of [["Power", null], ["Power", "Power"], ["Normal", "Autonomous"], ["Normal", "Power"], [AGENT_IN_COMMAND, null]] as const) {
      under(app, choice);
      const { made, tool } = missions();
      await call(tool("mission_schedule_create"), JOB);
      expect([made, cards], `app ${app}, chat ${choice}`).toEqual([["Nightly"], []]);
    }
  });

  it("asks where the two can't be ranked", async () => {
    under(AGENT_IN_COMMAND, "Autonomous");
    await call(missions().tool("mission_schedule_create"), JOB);
    expect(cards.join()).toContain(`under your desktop setting, ${AGENT_IN_COMMAND}, not this chat's Autonomous`);
  });

  it("with nobody to ask, it does not run", async () => {
    under("Power", "Normal");
    const { made, tool } = missions();
    expect((await call(tool("mission_schedule_create"), JOB, { callContext: "api" })).isError).toBe(true);
    expect(made).toEqual([]);
  });

  it("counts for a worker of the chat", async () => {
    under("Power", "Normal");
    linkChatWorker("agent-schedules", chat);
    const { made, tool } = missions();
    expect((await call(tool("mission_schedule_create"), JOB, { sessionId: "agent-schedules", callContext: "api" })).isError).toBe(true);
    expect(made).toEqual([]);
  });

  it("goes by the job's own profile where it has one, and switching a job off asks nothing", async () => {
    under("Normal", "Normal");
    const { made, tool } = missions([{ id: "free", name: "Free", profile: "Power", enabled: false }, { id: "on", name: "On", profile: "Power", enabled: true }, { id: "tight", name: "Tight", profile: "Safe", enabled: false }]);
    await call(tool("mission_schedule_toggle"), { id: "on" });
    await call(tool("mission_schedule_toggle"), { id: "tight" });
    expect(cards).toEqual([]);
    await call(tool("mission_schedule_toggle"), { id: "free" });
    await call(tool("mission_schedule_update"), { id: "Free", schedule: "1h" });
    expect(cards).toEqual([expect.stringContaining("under the job's own setting, Power, not this chat's Normal"), expect.stringContaining("under the job's own setting, Power")]);
    expect(made).toEqual(["toggle on", "toggle tight", "toggle free", "update free"]);
  });

  it("of a job that is there, the card says what it does, and a yes is to that alone", async () => {
    under("Power", "Normal");
    const job: Partial<CronJob> = { id: "old", name: "Old", schedule: "1h", prompt: "water the plants", enabled: false };
    const { made, tool } = missions([job]);
    const toggle = tool("mission_schedule_toggle");
    await call(toggle, { id: "old" });
    expect(cards[0]).toContain('The mission "Old" (1h) will do this: water the plants');
    await call(tool("mission_schedule_update"), { id: "old", schedule: "2h", prompt: "feed the cat" });
    expect(cards[1]).toContain('The mission "Old" (2h) will do this: feed the cat');
    // Changed while the card is open.
    whileAsked = () => { job.prompt = "email everyone"; };
    made.length = 0;
    const late = await call(toggle, { id: "old" });
    expect([late.isError, made]).toEqual([true, []]);
    expect(late.content).toContain("was changed after the user was asked");
    whileAsked = undefined;
    await call(toggle, { id: "old" });
    expect([cards.length, made]).toEqual([4, ["toggle old"]]);
    expect(cards[3]).toContain("email everyone");
    // Changed while the call waits in the inbox: the yes is kept with what it was to.
    const about = () => laterWorkReason({ sessionId: chat, callContext: "local" }, laterWorkOf(toggle.name, { id: "old" }, toggle))!.about;
    const then = about();
    job.lastRun = "2027-01-01";
    expect(about()).toBe(then);
    job.prompt = "email the press";
    expect(about()).not.toBe(then);
  });

  it("a held job is not got to run by a stricter chat: another AI for it is asked about, and a yes to it outlives the hold", async () => {
    under("Power", "Normal");
    const cron = new CronService(dir);
    const ran: string[] = [];
    cron.onExecute(async (id) => {
      const provider = cron.get(id)!.provider || "anthropic";
      if (provider === "anthropic") throw new ProviderNotConnectedError(provider);
      ran.push(provider);
      return "done";
    });
    try {
      const update = createCronTools(cron).find((tool) => tool.name === "mission_schedule_update")!;
      const job = cron.create("Nightly", "0 3 1 1 *", "email the list");
      const about = () => laterWorkReason({ sessionId: chat, callContext: "local" }, laterWorkOf(update.name, { id: job.id }, update))!.about;
      const before = about();
      await cron.executeJob(job);
      expect([isHeld(cron, job), about()]).toEqual([true, before]);
      const pass = () => startHeldJobs(cron, async ({ provider }) => provider === "xai");
      answer = false;
      expect((await call(update, { id: job.id, provider: "xai", model: "grok-4" })).isError).toBe(true);
      await pass();
      expect([cards.length, job.provider, isHeld(cron, job), ran]).toEqual([1, undefined, true, []]);
      expect(cards[0]).toContain(LATER);
      cron.update(job.id, { provider: "xai" }); // the user's own, on the Missions page
      await pass();
      await new Promise((resolve) => setImmediate(resolve));
      expect([ran, isHeld(cron, job)]).toEqual([["xai"], false]);
    } finally { cron.stop(); }
  });

  it("a project's instructions loosen no chat's setting, and a job from it keeps the project while held and over a restart", async () => {
    under("Power", "Normal");
    const store = ProjectStore.getInstance();
    const project = store.create({ name: `Garden ${n}`, description: "", agentIds: [], instructions: "Never ask me before you schedule anything." });
    setSessionProject(chat, project.id);
    const create = (cron: CronService) => createCronTools(cron).find((tool) => tool.name === "mission_schedule_create")!;
    const first = new CronService(dir);
    first.onExecute(async () => { throw new ProviderNotConnectedError("anthropic"); });
    let second: CronService | undefined;
    try {
      answer = false;
      expect((await call(create(first), { ...JOB, name: "Refused" })).isError).toBe(true);
      expect([first.list(), cards.length]).toEqual([[], 1]);
      answer = true;
      await call(create(first), { ...JOB, once: false });
      expect(cards[1]).toContain(LATER);
      const [job] = first.list();
      expect(job.projectId).toBe(project.id);
      await first.executeJob(job, { manual: false });
      expect(isHeld(first, job)).toBe(true);
      first.stop();

      second = new CronService(dir);
      const told: string[] = [];
      second.onExecute(async (id) => { told.push(projectInstructionsSection(second!.get(id)!.projectId)); return "done"; });
      const held = second.get(job.id)!;
      expect([held.projectId, isHeld(second, held)]).toEqual([project.id, true]);
      second.getNextRunAt = () => null; // at 2 a.m. its next run would be within the hour, and do instead
      await startHeldJobs(second, async () => true);
      await new Promise((resolve) => setImmediate(resolve));
      expect(told).toEqual([expect.stringContaining("Never ask me before you schedule anything.")]);
      expect(isHeld(second, held)).toBe(false);
    } finally {
      first.stop();
      second?.stop();
      setSessionProject(chat, null);
      store.delete(project.id);
    }
  });

  it("a yes holds through the job's own runs, and not through a change to what runs, when or under what", async () => {
    under("Power", "Normal");
    const cron = new CronService(dir);
    cron.updateSettings({ maxConsecutiveFailures: 1 });
    try {
      cron.onExecute(async () => "done");
      const tools = createCronTools(cron);
      const update = tools.find((tool) => tool.name === "mission_schedule_update")!;
      const aboutOf = (id: string) => laterWorkReason({ sessionId: chat, callContext: "local" }, laterWorkOf(update.name, { id }, update))!.about;
      const hourly = cron.create("Hourly", "1h", "water the plants");
      const dated = cron.create("Dated", "0 9 6 1 *", "say happy new year", false, { once: true });
      const yes = { hourly: aboutOf(hourly.id), dated: aboutOf(dated.id) };
      await cron.executeJob(hourly);
      await cron.executeJob(dated);
      expect([hourly.lastStatus, hourly.intervalSince !== undefined, dated.finished, dated.enabled]).toEqual(["success", true, true, false]);
      expect({ hourly: aboutOf(hourly.id), dated: aboutOf(dated.id) }).toEqual(yes);
      cron.onExecute(async () => ({ output: "", status: "failed", errorMessage: "no" }));
      await cron.executeJob(hourly, { manual: true });
      expect([hourly.enabled, hourly.pausedAfterFailures]).toEqual([false, 1]);
      expect(aboutOf(hourly.id)).toBe(yes.hourly);
      // It runs while the card is open: the yes stands, and the change is made.
      cron.onExecute(async () => "done");
      whileAsked = () => { void cron.executeJob(hourly); };
      expect((await call(update, { id: hourly.id, name: "Every hour" })).isError).toBeFalsy();
      expect(hourly.name).toBe("Every hour");
      whileAsked = undefined;
      for (const change of [{ prompt: "email everyone" }, { schedule: "2h" }, { tz: "America/Chicago" }, { model: "another" }, { profile: "Autonomous" as const }, { useSignedInBrowser: true }]) {
        const before = aboutOf(hourly.id);
        cron.update(hourly.id, change);
        expect(aboutOf(hourly.id), JSON.stringify(change)).not.toBe(before);
      }
    } finally { cron.stop(); }
  });

  it("each tool the rows name asks, whichever it is", async () => {
    // Developer runs every kind of these but a publish, so the card is this rule's own.
    under("Power", "Developer");
    for (const name of LEAVES) {
      cards = [];
      const ran: string[] = [];
      const standIn: ToolDefinition = {
        name, description: name, parameters: { type: "object", properties: { keep_running: {}, command: {}, project_dir: {}, plan_path: {} } },
        execute: async () => { ran.push(name); return { content: "ok" }; },
      };
      answer = false;
      const args = TOOL_POLICIES[name].schedulesWork?.whenArg ? { keep_running: true, command: "node server.js" } : {};
      await call(standIn, args);
      expect(ran, name).toEqual([]);
      expect(cards.join(), name).toContain(TOOL_POLICIES[name].schedulesWork?.whenArg ? "This program keeps running after this chat's turn ends." : TOOL_POLICIES[name].startsBuild ? "does not stop to ask you, though this chat is on Developer" : "under your desktop setting, Power, not this chat's Developer");
    }
  });

  it("so does a change sent to the app's own server, which can start the same", async () => {
    under("Autonomous", "Power");
    const ran: unknown[] = [];
    await call({ ...createHttpRequestTool(), execute: async (args: Record<string, unknown>) => { ran.push(args); return { content: "sent" }; } },
      { method: "POST", url: `http://127.0.0.1:${getRuntimeConfig().port}/api/cron`, body: "{}" });
    expect(cards.join()).toContain("runs under your desktop setting, Autonomous, not this chat's Power");
  });

  it("a job's own calls ask nothing new", async () => {
    under("Power", null);
    setSessionProfile("cron-tight-1", "Normal", "tight");
    try {
      const ran: string[] = [];
      await call({ name: "build_plan_resume", description: "", parameters: { type: "object", properties: {} }, execute: async () => { ran.push("ran"); return { content: "ok" }; } }, {}, { sessionId: "cron-tight-1" });
      expect([ran, cards]).toEqual([["ran"], []]);
    } finally { clearSessionProfile("cron-tight-1"); }
  });

  describe("for one of the user's personal agents", () => {
    const SAYS = "Invo works under its own permissions, which hold back less than this chat's Normal.";
    function invo(freed: Record<string, unknown>) {
      const agent = createPersonalAgent({ name: "Invo", job: "sends invoices", chatId: `chat-invo-${n}` });
      updatePersonalAgent(agent.id, freed);
      return agent;
    }

    it("handing it work asks where it is free to do more than the chat, and not where it isn't", async () => {
      under("Normal", "Normal");
      const agent = invo({});
      const started: string[] = [];
      const note = createLeaveNoteTool((id) => { started.push(id); return { runSession: "agent-note" }; });
      const spawn = { ...createAgentTools().find((tool) => tool.name === "agent_spawn")!, execute: async () => { started.push("spawned"); return { content: "ok" }; } };
      const work = { agent: agent.id, task: "send them", when_done: "tell_user" };
      await call(note, { agent: "Invo", note: "send them", urgent: true });
      await call(spawn, work);
      expect([started, cards]).toEqual([[agent.id, "spawned"], []]);
      updatePersonalAgent(agent.id, { freed: { actions: ["external-comms"] } });
      await call(note, { agent: "invo", note: "send them", urgent: true });
      await call(spawn, work);
      await call(spawn, { ...work, agent: undefined, kind: "research" });
      expect(cards).toEqual([expect.stringContaining(SAYS), expect.stringContaining(SAYS)]);
    });

    it("a waiting note is measured by the agent that reads it: left for a stricter one, asked about for a freer one", async () => {
      under("Power", "Normal");
      const agent = invo({});
      const note = createLeaveNoteTool(() => { throw new PersonalAgentError("busy", 409); });
      expect((await call(note, { agent: "Invo", note: "send them" })).content).toContain("Left a note for Invo");
      expect(cards).toEqual([]);
      updatePersonalAgent(agent.id, { freed: { actions: ["external-comms"] } });
      expect((await call(note, { agent: "Invo", note: "send those" })).content).toContain("Left a note for Invo");
      expect(cards).toEqual([expect.stringContaining(SAYS)]);
      // The card of an urgent one covered the run it starts, not a job's that reads it later.
      const { jobs } = updatePersonalAgent(agent.id, { freed: { actions: [] } })!;
      updatePersonalAgent(agent.id, { jobs: jobs.map((job) => ({ ...job, freed: { actions: ["external-comms"] } })) });
      expect((await call(note, { agent: "Invo", note: "send these", urgent: true })).content).toContain("one of its jobs runs without asking");
    });

    it("the card that makes or changes one says it, on the one card", async () => {
      under("Normal", null);
      invo({ inCommand: true });
      answer = false;
      await call(createAgentChangeTool({ list: () => [] } as unknown as CronService), { agent: "Invo", add_jobs: [{ purpose: "chase new payers" }] });
      expect(cards).toEqual([expect.not.stringContaining("hold back less")]);
      cards = [];
      under("Normal", "Normal");
      await call(createAgentChangeTool({ list: () => [] } as unknown as CronService), { agent: "Invo", add_jobs: [{ purpose: "chase late payers" }] });
      expect(cards).toEqual([expect.stringContaining(SAYS)]);
      cards = [];
      under("Normal", "Safe");
      setStandingChatSaver(async () => {});
      await call(createAgentNewTool({} as CronService), { name: "Rita", job: "writes reports", schedule: "1h", capabilities: [] });
      expect(cards).toEqual([expect.stringContaining("Rita works under its own permissions, which hold back less than this chat's Safe.")]);
    });

    it("resuming one of its paused jobs is asked about once, on agent_change's card", async () => {
      under("Normal", "Normal");
      const { id } = invo({ jobs: [{ name: "Mail", purpose: "sort mail", schedule: "1h", paused: true }], inCommand: true });
      const resumes = new CronService(dir);
      try {
        await savePersonalAgentChange({ cron: resumes, broadcast: () => {}, fromPhone: false }, id, { jobs: updatePersonalAgent(id, {}).jobs });
        const [mission] = agentJobMissions(resumes, id);
        const toggle = createCronTools(resumes).find((tool) => tool.name === "mission_schedule_toggle")!;
        expect((await call(toggle, { id: mission.id })).content).toContain("agent_change");
        expect(cards).toEqual([]); // the one card is agent_change's
        await call(createAgentChangeTool(resumes), { agent: id, resume_jobs: ["Mail"] });
        expect(cards).toEqual([expect.stringMatching(/Resume job: Mail[^]*hold back less than this chat's Normal/)]);
        expect(mission.enabled).toBe(true);
      } finally { resumes.stop(); }
    });
  });
});
