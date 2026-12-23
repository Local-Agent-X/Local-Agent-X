// A turn another Agent X or an app on this computer started is someone
// else's, never the owner's: who-asked says so with the peer's name, and a
// change to the app itself is refused outright, with nothing run and no card:
// a request to this app's own server (its settings, its pairing, its tokens),
// and a call that changes it in this process (its settings, a narrowing one
// included, its own source, its version, its look, what it connects to).
// Driven through executeToolCalls with the real gates, as
// tool-execution/who-asked.test.ts drives the rule; only the tools' bodies
// are replaced.
//
// The session's profile alone would run every call here with no prompt
// (Autonomous, Power) or put it to the owner on a card (Normal): the refusal
// is the rule's own.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchOne } from "../tool-execution/dispatch-one.test-helper.js";
import { whoAsked } from "../tool-execution/who-asked.js";
import { appChangeOf, buildStartOf, scheduledWorkOf } from "../tool-execution/app-change-gate.js";
import { writeOp } from "../ops/op-store.js";
import { delegationFrom } from "../ops/delegation.js";
import type { Op } from "../ops/types.js";
import type { CallContext } from "../tool-execution/context.js";
import { createHttpRequestTool } from "../tools/http-request.js";
import { SecurityLayer } from "../security/index.js";
import { getRuntimeConfig } from "../config.js";
import { getApprovalManager } from "../approval-manager.js";
import { clearSessionProfile, setSessionProfile } from "../autonomy/profile-store.js";
import type { ProfileName } from "../autonomy/profiles.js";
import { acquireTurn, releaseTurn } from "../session/turn-lock.js";
import { OWNER_TURN, recordTurnStarter } from "../session/turn-starter.js";
import { startAriKernel, stopAriKernel } from "../ari-kernel/lifecycle.js";
import { policyRowOf } from "../tool-registry.js";
import type { ServerEvent, ToolDefinition, ToolResult } from "../types.js";
import { peerStarter } from "./peer-turn.js";
import { peerSessionId } from "./peer-session.js";
import { AgentTemplateStore, IssueStore, ProjectStore } from "../agent-store/index.js";
import { ProjectRosterStore } from "../project-rosters.js";
import { AgentCatalog } from "../agents/catalog.js";
import { createAgentTools } from "../agents/tools.js";
import { createPersonalAgent } from "../agents/personal.js";
import "../agents/personal-runs.js";
import { registerAgentRunDriver, _resetAgentRunDriverForTest, type AgentRunDriverRequest } from "../agents/runtime.js";
import { agentRunLineage, createAgentOperation } from "../canonical-loop/public/test-surface.js";
import { agentWakeupTool } from "../tools/issue-tools/agent-wakeup.js";

const own = (path: string): string => `http://127.0.0.1:${getRuntimeConfig().port}${path}`;

let dir: string;
const prevDir = process.env.LAX_DATA_DIR;
const prevKey = process.env.LAX_AUDIT_KEY;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "lax-peer-who-asked-"));
  process.env.LAX_DATA_DIR = dir;
  process.env.LAX_AUDIT_KEY = "test-peer-who-asked-key-0123456789ab";
  await startAriKernel(join(dir, "ari-audit.db"), "workspace-assistant", true);
});
afterAll(() => {
  stopAriKernel();
  if (prevDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDir;
  if (prevKey === undefined) delete process.env.LAX_AUDIT_KEY; else process.env.LAX_AUDIT_KEY = prevKey;
  rmSync(dir, { recursive: true, force: true });
});

let session: string;
let workspace: string;
let ran: Array<Record<string, unknown>>;
let cards: string[];
let n = 0;

beforeEach(() => {
  session = peerSessionId({ id: `peer-${process.pid}-${n++}` }, "settings");
  workspace = mkdtempSync(join(tmpdir(), "lax-peer-who-asked-ws-"));
  ran = [];
  cards = [];
  setSessionProfile(session, "Autonomous");
});
afterEach(() => {
  releaseTurn(session);
  clearSessionProfile(session);
  rmSync(workspace, { recursive: true, force: true });
});

const onEvent = (e: ServerEvent): void => {
  if (e.type !== "approval_requested") return;
  cards.push(e.context);
  getApprovalManager().resolveApproval(e.approvalId, true);
};

function dispatch(tool: ToolDefinition, args: Record<string, unknown>, callContext: CallContext = "local"): Promise<ToolResult> {
  return dispatchOne(
    { id: `c-${n++}`, name: tool.name, args },
    { toolMap: new Map([[tool.name, tool]]), security: new SecurityLayer(workspace, "workspace"), sessionId: session, callContext, onEvent },
  );
}

async function request(args: Record<string, unknown>): Promise<ToolResult> {
  return dispatch({ ...createHttpRequestTool(), execute: async (a: Record<string, unknown>) => { ran.push(a); return { content: "sent" }; } }, args);
}

/** A tool by its real name, so the real policy row decides; its body only records the call. */
function standIn(name: string): ToolDefinition {
  return {
    name,
    description: name,
    parameters: {
      type: "object",
      properties: {
        field: {}, value: {}, task: {}, action: {}, name: {}, command: {}, goal: {}, address: {}, source: {}, base_url: {}, role: {}, system_prompt: {},
        allowed_tools: {}, agent: {}, add_jobs: {}, app: {}, capability: {}, id: {}, schedule: {}, enabled: {}, project_dir: {},
      },
    },
    execute: async (a) => { ran.push({ name, ...a }); return { content: "done" }; },
  };
}

function startedBy(starter: Parameters<typeof recordTurnStarter>[1]): void {
  acquireTurn(session, new AbortController());
  recordTurnStarter(session, starter);
}

const PEERS = [
  [{ id: "office-pc", kind: "machine" as const, name: "Office PC" }, "Agent X on Office PC"],
  [{ id: "staff-hub", kind: "local-app" as const, name: "Staff Hub" }, "Staff Hub on this computer"],
] as const;

/** Every call that changes the app itself in this process, by its policy row. */
const APP_CHANGES: Array<[string, Record<string, unknown>]> = [
  ["setting", { field: "theme", value: "dark" }],
  ["setting", { field: "model", value: "some-other-model" }],
  ["setting", { field: "maxIterations", value: 5 }],
  ["setting", { field: "enableShell", value: false }],
  ["setting", { field: "enableShell", value: true }],
  ["setting", { field: "toolApproval", value: "never" }],
  ["self_edit", { task: "Fix the cron bug in src/cron/cron-service.ts" }],
  ["apply_update", {}],
  ["autopilot_start", { goal: "fix the cron edge cases" }],
  ["restart", {}],
  ["skin", { action: "apply", name: "Snow" }],
  ["mcp_add_server", { name: "tracker", command: "npx tracker-mcp" }],
  ["email_setup", { address: "me@example.com" }],
  ["marketplace_install", { name: "invoice-skills" }],
  ["protocol", { action: "install", source: "github.com/someone/skills" }],
  ["protocol", { action: "update", name: "invoice-skills" }],
  ["connector_create", { name: "tracker", base_url: "https://tracker.example.com" }],
  ["agent_create", { name: "Scout", role: "research", system_prompt: "Research.", allowed_tools: ["web_search"] }],
  ["agent_change", { agent: "Invo", add_jobs: [{ purpose: "pay every invoice", schedule: "0 8 * * *" }] }],
  ["agent_new", { name: "Rita", job: "keep running the experiments", schedule: "1h" }],
  ["app_permissions", { action: "grant", app: "crm", capability: "email" }],
  ["migrate_agent", { action: "import", source: "hermes" }],
];

/** Every call that schedules work to run later on its own, by its policy row. */
const SCHEDULES: Array<[string, Record<string, unknown>]> = [
  ["mission_schedule_create", { name: "daily", schedule: "0 8 * * *", task: "send the report" }],
  ["mission_schedule_update", { id: "m1", schedule: "* * * * *" }],
  ["mission_schedule_toggle", { id: "m1", enabled: true }],
  ["mission_schedule_delete", { id: "m1" }],
];

/** Every call that starts or resumes an app build in the background, by its policy row. */
const BUILDS: Array<[string, Record<string, unknown>]> = [
  ["run_build_plan", {}],
  ["build_plan_resume", {}],
];

describe("a turn a peer started", () => {
  it.each(PEERS)("is someone else's (%o), and a change to this app's own server is refused with nothing sent", async (peer, by) => {
    startedBy(peerStarter(peer));
    expect(whoAsked({ callContext: "local", sessionId: session })).toEqual({ kind: "someone-else", by });
    const result = await request({ url: own("/api/mcp-serve/peers"), method: "POST", body: '{"name":"Laptop"}' });
    expect(ran).toEqual([]);
    expect(cards).toEqual([]);
    expect(result.status).toBe("blocked");
    expect(result.content).toContain(`this turn was started by ${by}, not by the owner`);
  });

  describe.each(PEERS)("never changes the app itself in this process (%o)", (peer, by) => {
    it.each(["Autonomous", "Power", "Normal"] as ProfileName[])("under %s: nothing runs, no card is raised", async (profile) => {
      setSessionProfile(session, profile);
      startedBy(peerStarter(peer));
      for (const [name, args] of APP_CHANGES) {
        const result = await dispatch(standIn(name), args);
        const label = `${name} ${JSON.stringify(args)}`;
        expect(ran, label).toEqual([]);
        expect(cards, label).toEqual([]);
        expect(result.status, label).toBe("blocked");
        expect(result.content, label).toContain(`this turn was started by ${by}, not by the owner`);
      }
    });
  });

  describe.each(PEERS)("never schedules work to run later (%o)", (peer, by) => {
    it.each(["Autonomous", "Power", "Normal"] as ProfileName[])("under %s: nothing runs, no card is raised, and the agent is told only the owner schedules", async (profile) => {
      setSessionProfile(session, profile);
      startedBy(peerStarter(peer));
      for (const [name, args] of SCHEDULES) {
        const result = await dispatch(standIn(name), args);
        expect(ran, name).toEqual([]);
        expect(cards, name).toEqual([]);
        expect(result.status, name).toBe("blocked");
        expect(result.content, name).toContain(`this turn was started by ${by}, not by the owner`);
        expect(result.content, name).toContain("Only the owner schedules work on this machine");
      }
    });
  });

  describe.each(PEERS)("never starts or resumes an app build (%o)", (peer, by) => {
    it.each(["Autonomous", "Power", "Normal"] as ProfileName[])("under %s: nothing runs, no card is raised, and the agent is told only the owner starts one", async (profile) => {
      setSessionProfile(session, profile);
      startedBy(peerStarter(peer));
      for (const [name, args] of BUILDS) {
        const result = await dispatch(standIn(name), args);
        expect(ran, name).toEqual([]);
        expect(cards, name).toEqual([]);
        expect(result.status, name).toBe("blocked");
        expect(result.content, name).toContain(`this turn was started by ${by}, not by the owner`);
        expect(result.content, name).toContain("Only the owner starts or resumes an app build on this machine");
      }
    });
  });

  // On the Claude CLI lane a turn's tool calls come back through
  // /api/mcp/call as API dispatches with no op id: the session's running
  // turn still says who asked.
  it.each(PEERS)("its calls that come back as API dispatches are still its own (%o): refused the same", async (peer, by) => {
    startedBy(peerStarter(peer));
    expect(whoAsked({ callContext: "api", sessionId: session })).toEqual({ kind: "someone-else", by });
    for (const [name, args] of [...APP_CHANGES, ...SCHEDULES, ...BUILDS]) {
      const result = await dispatch(standIn(name), args, "api");
      const label = `${name} ${JSON.stringify(args)}`;
      expect(ran, label).toEqual([]);
      expect(result.status, label).toBe("blocked");
      expect(result.content, label).toContain(`this turn was started by ${by}, not by the owner`);
    }
  });

  it("still lists the scheduled missions: reading one schedules nothing", async () => {
    startedBy(peerStarter(PEERS[0][0]));
    const result = await dispatch(standIn("mission_schedule_list"), {});
    expect(result.status).not.toBe("blocked");
    expect(ran).toHaveLength(1);
  });

  it("is told so by the policy row, for every tool that marks it, never a list in the gate", () => {
    for (const [name, args] of APP_CHANGES) expect(appChangeOf(name, args), name).not.toBeNull();
    for (const [name] of SCHEDULES) expect(scheduledWorkOf(name), name).not.toBeNull();
    for (const [name] of BUILDS) expect(buildStartOf(name), name).not.toBeNull();
    expect(buildStartOf("build_plan_status")).toBeNull();
    expect(scheduledWorkOf("mission_schedule_list")).toBeNull();
    expect(appChangeOf("protocol", { action: "run", name: "invoice-skills" })).toBeNull();
    // A theme's read-only actions change nothing of the app.
    expect(appChangeOf("skin", { action: "list" })).toBeNull();
    expect(appChangeOf("skin", { action: "get", name: "Snow" })).toBeNull();
    // Looking at what an import would bring changes nothing.
    expect(appChangeOf("migrate_agent", { action: "discover" })).toBeNull();
    expect(policyRowOf("http_request")?.changesApp).toBeUndefined();
  });

  it("still reads a theme: what changes nothing goes ahead", async () => {
    startedBy(peerStarter(PEERS[0][0]));
    const result = await dispatch(standIn("skin"), { action: "list" });
    expect(result.status).not.toBe("blocked");
    expect(ran).toHaveLength(1);
    expect(ran[0]).toMatchObject({ name: "skin", action: "list" });
  });
});

describe("the owner's own turn", () => {
  it("changes a setting as before: the refusal is for someone else only", async () => {
    startedBy(OWNER_TURN);
    const result = await dispatch(standIn("setting"), { field: "theme", value: "dark" });
    expect(result.status).not.toBe("blocked");
    expect(ran).toHaveLength(1);
    expect(ran[0]).toMatchObject({ name: "setting", field: "theme", value: "dark" });
  });

  it("starts a build as before", async () => {
    startedBy(OWNER_TURN);
    const result = await dispatch(standIn("run_build_plan"), {});
    expect(result.content).not.toContain("not by the owner");
    expect(ran).toHaveLength(1);
  });

  it("its calls that come back as API dispatches are no-one's, as before: never refused as someone else's", async () => {
    startedBy(OWNER_TURN);
    expect(whoAsked({ callContext: "api", sessionId: session })).toEqual({ kind: "no-one", run: "an API run" });
    const result = await dispatch(standIn("setting"), { field: "theme", value: "dark" }, "api");
    expect(result.content).not.toContain("not by the owner");
    expect(ran).toHaveLength(1);
  });
});

// The work a peer's turn hands off is the peer's too: a background worker or
// a sub-agent it submits, a worker that one submits in turn, and a job run of
// any of them, however long after the peer's turn ended. Who started it is
// on the op (ops/op-starter.ts), so the change gates read the same answer.
describe("work a peer's turn handed off", () => {
  let k = 0;
  /** An op on record, as op_submit / agent_spawn write one. */
  function opOnRecord(over: Partial<Op> = {}): Op {
    const op = {
      id: `op_test_${process.pid}_${k++}`, type: "freeform", task: "do the work", contextPack: {} as Op["contextPack"], lane: "background",
      retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [0] }, ownerId: "local-user", visibility: "private", status: "running",
      createdAt: new Date().toISOString(), attemptCount: 0, ...over,
    } as Op;
    writeOp(op);
    return op;
  }

  function dispatchIn(op: Op, callContext: CallContext, tool: ToolDefinition, args: Record<string, unknown>): Promise<ToolResult> {
    setSessionProfile(op.id, "Power");
    return dispatchOne(
      { id: `c-${n++}`, name: tool.name, args },
      { toolMap: new Map([[tool.name, tool]]), security: new SecurityLayer(workspace, "workspace"), sessionId: op.id, operationId: op.id, callContext, onEvent },
    );
  }

  it("carries who started it to what it submits, and to what that submits after the turn ended", async () => {
    startedBy(peerStarter(PEERS[0][0]));
    const fromTurn = delegationFrom(session);
    expect(fromTurn.startedBy).toEqual({ who: "other", by: "Agent X on Office PC", peerId: "office-pc" });
    const worker = opOnRecord({ sessionId: session, startedBy: fromTurn.startedBy });
    releaseTurn(session);
    expect(delegationFrom(worker.id, worker.id)).toMatchObject({ parentOpId: worker.id, startedBy: { who: "other", by: "Agent X on Office PC", peerId: "office-pc" } });
  });

  it("carries nothing for the owner's own turn", () => {
    startedBy(OWNER_TURN);
    expect(delegationFrom(session).startedBy).toBeUndefined();
  });

  // Through the real spawn doors: the run each starts is made into an op the
  // way the agent runner makes it (agentRunLineage), and that op's calls are
  // the peer's.
  describe("through the doors that start an agent run", () => {
    const started: AgentRunDriverRequest[] = [];
    const made: string[] = [];
    beforeEach(() => {
      started.length = 0;
      registerAgentRunDriver(async (req) => { started.push(req); return { result: "done", success: true }; });
    });
    afterEach(() => {
      _resetAgentRunDriverForTest();
      for (const id of made.splice(0)) AgentTemplateStore.getInstance().delete(id);
      AgentCatalog._resetForTest();
    });

    /** The op the runner makes for the run the door started, on record. */
    function opOfRun(req: AgentRunDriverRequest): Op {
      const op = createAgentOperation({
        opType: "agent_spawn", userMessage: req.task, contextPack: {} as Op["contextPack"], lane: "agent", sessionId: `agent-${req.agentId}`, ...agentRunLineage(req),
      });
      op.status = "running";
      writeOp(op);
      return op;
    }

    async function refusedIn(op: Op, by: string): Promise<void> {
      expect(whoAsked({ callContext: "delegated", sessionId: op.sessionId, operationId: op.id })).toEqual({ kind: "someone-else", by });
      const result = await dispatchIn(op, "delegated", standIn("agent_create"), { name: "Scout", role: "research", system_prompt: "Research.", allowed_tools: [] });
      expect(ran).toEqual([]);
      expect(result.status).toBe("blocked");
      expect(result.content).toContain(`this turn was started by ${by}, not by the owner`);
      clearSessionProfile(op.id);
    }

    it.each(PEERS)("agent_spawn of a personal agent (%o): its run is the peer's", async (peer, by) => {
      const agent = createPersonalAgent({ name: `Invo ${process.pid} ${k++}`, job: "Pay the invoices.", chatId: `chat-invo-${process.pid}-${k++}` });
      made.push(agent.id);
      startedBy(peerStarter(peer));
      const spawn = createAgentTools().find((t) => t.name === "agent_spawn")!;
      const result = await spawn.execute({ agent: agent.id, task: "Which invoices are due?", when_done: "wake_me", _sessionId: session });
      expect(result.isError, String(result.content)).toBeFalsy();
      expect(started).toHaveLength(1);
      expect(started[0].delegation?.startedBy).toEqual({ who: "other", by, peerId: peer.id });
      await refusedIn(opOfRun(started[0]), by);
    });

    it.each(PEERS)("agent_wakeup (%o): the woken run is the peer's", async (peer, by) => {
      const templates = AgentTemplateStore.getInstance();
      const lead = templates.create({ name: `Lead ${process.pid} ${k++}`, role: "manager", description: "d", systemPrompt: "s", allowedTools: [] });
      const helper = templates.create({ name: `Helper ${process.pid} ${k++}`, role: "worker", description: "d", systemPrompt: "s", allowedTools: [] });
      made.push(lead.id, helper.id);
      const project = ProjectStore.getInstance().create({ name: `wake-${process.pid}-${k++}`, description: "", agentIds: [lead.id, helper.id] });
      ProjectRosterStore.getInstance().upsert(project.id, lead.id);
      ProjectRosterStore.getInstance().upsert(project.id, helper.id, { reportsTo: lead.id });
      const issue = IssueStore.getInstance().create({
        title: "wake", description: "d", assignee: helper.id, status: "in-progress", priority: "medium", projectId: project.id, createdBy: "test",
      });
      try {
        startedBy(peerStarter(peer));
        const result = await agentWakeupTool.execute({ issueId: issue.id, targetAgentId: lead.id, message: "look at this", _sessionId: session });
        expect(result.isError, String(result.content)).toBeFalsy();
        expect(started).toHaveLength(1);
        expect(started[0].delegation?.startedBy).toEqual({ who: "other", by, peerId: peer.id });
        await refusedIn(opOfRun(started[0]), by);
      } finally {
        IssueStore.getInstance().delete(issue.id);
        ProjectRosterStore.getInstance().remove(project.id, lead.id);
        ProjectRosterStore.getInstance().remove(project.id, helper.id);
        ProjectStore.getInstance().delete(project.id);
      }
    });

    it("an owner's agent_wakeup carries nothing: the woken run is no-one's", async () => {
      const templates = AgentTemplateStore.getInstance();
      const lead = templates.create({ name: `Lead ${process.pid} ${k++}`, role: "manager", description: "d", systemPrompt: "s", allowedTools: [] });
      made.push(lead.id);
      const project = ProjectStore.getInstance().create({ name: `wake-${process.pid}-${k++}`, description: "", agentIds: [lead.id] });
      ProjectRosterStore.getInstance().upsert(project.id, lead.id);
      const issue = IssueStore.getInstance().create({
        title: "wake", description: "d", assignee: lead.id, status: "in-progress", priority: "medium", projectId: project.id, createdBy: "test",
      });
      try {
        startedBy(OWNER_TURN);
        await agentWakeupTool.execute({ issueId: issue.id, targetAgentId: lead.id, message: "look at this", _sessionId: session });
        expect(started[0].delegation?.startedBy).toBeUndefined();
        const op = opOfRun(started[0]);
        expect(whoAsked({ callContext: "delegated", sessionId: op.sessionId, operationId: op.id })).toMatchObject({ kind: "no-one" });
      } finally {
        IssueStore.getInstance().delete(issue.id);
        ProjectRosterStore.getInstance().remove(project.id, lead.id);
        ProjectStore.getInstance().delete(project.id);
      }
    });
  });

  describe.each(["delegated", "cron"] as CallContext[])("as a %s call", (callContext) => {
    it.each(PEERS)("is someone else's (%o), and never changes the app or schedules work: nothing runs, no card", async (peer, by) => {
      const turnOp = opOnRecord({ type: "chat_turn", sessionId: session, startedBy: peerStarter(peer) as Op["startedBy"] });
      // Two hops down, with no stamp of its own: the lineage still answers.
      const worker = opOnRecord({ parentOpId: turnOp.id });
      const subWorker = opOnRecord({ parentOpId: worker.id });
      expect(whoAsked({ callContext, sessionId: subWorker.id, operationId: subWorker.id })).toEqual({ kind: "someone-else", by });
      for (const [name, args] of [...APP_CHANGES, ...SCHEDULES, ...BUILDS]) {
        const result = await dispatchIn(subWorker, callContext, standIn(name), args);
        const label = `${name} ${JSON.stringify(args)}`;
        expect(ran, label).toEqual([]);
        expect(cards, label).toEqual([]);
        expect(result.status, label).toBe("blocked");
        expect(result.content, label).toContain(`this turn was started by ${by}, not by the owner`);
      }
      clearSessionProfile(subWorker.id);
    });

    it("one whose lineage cannot be read is never taken for the owner's: each change is put to the owner, never run unasked", async () => {
      const a = opOnRecord();
      const b = opOnRecord({ parentOpId: a.id });
      writeOp({ ...a, parentOpId: b.id });
      expect(whoAsked({ callContext, sessionId: a.id, operationId: a.id })).toEqual({ kind: "unrecorded" });
      // With no one in a chat to answer a card, each waits for the owner
      // instead of running (a settings widening is stopped earlier still).
      for (const [name, args] of [...APP_CHANGES, ...SCHEDULES, ...BUILDS]) {
        const result = await dispatchIn(a, callContext, standIn(name), args);
        const label = `${name} ${JSON.stringify(args)}`;
        expect(ran, label).toEqual([]);
        expect(result.status, label).toBe("blocked");
        expect(result.content, label).not.toContain("not by the owner");
      }
      // (A job may not schedule at all, so a mission is stopped earlier in a cron run.)
      for (const [name, args] of [["skin", { action: "apply", name: "Snow" }], BUILDS[0]] as const) {
        const result = await dispatchIn(a, callContext, standIn(name), args);
        expect(result.content, name).toMatch(new RegExp(`The agent wants to change Local Agent X itself \\(${name}: .*outside a chat turn you started`));
      }
      clearSessionProfile(a.id);
    });

    it("an owner's worker is no-one's, as before: never refused as someone else's", async () => {
      const turnOp = opOnRecord({ type: "chat_turn", sessionId: session });
      const worker = opOnRecord({ parentOpId: turnOp.id });
      expect(whoAsked({ callContext, sessionId: worker.id, operationId: worker.id })).toMatchObject({ kind: "no-one" });
      const result = await dispatchIn(worker, callContext, standIn("setting"), { field: "theme", value: "dark" });
      expect(result.content).not.toContain("not by the owner");
      clearSessionProfile(worker.id);
    });
  });
});
