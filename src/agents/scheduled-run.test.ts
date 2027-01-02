// A scheduled job that belongs to an agent runs as that agent and reports how
// it ended: a personal agent's job as its background run, a project teammate's
// heartbeat as that teammate with its own tools.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-scheduled-run-"));

const { AgentTemplateStore } = await import("../agent-store/index.js");
const { boundAgentOf } = await import("../session/agent-binding.js");
const { registerAgentRunDriver, _resetAgentRunDriverForTest } = await import("./runtime.js");
const personal = await import("./personal.js");
const { runScheduledAgentJob } = await import("./scheduled-run.js");

const { registerAgentLifecycleEvents } = await import("../server/handler-events-agent-result.js");
const { EventBus } = await import("../event-bus.js");
const { ProviderNotConnectedError } = await import("../agent-request/unattended-provider.js");
const { inboxStore } = await import("../inbox/index.js");

type DriverRequest = Parameters<Parameters<typeof registerAgentRunDriver>[0]>[0];

const store = AgentTemplateStore.getInstance();
const started: DriverRequest[] = [];
let outcome: { result: string; success: boolean; notConnected?: string } = { result: "3 mails read; 1 reply waits for approval.", success: true };

beforeEach(() => {
  started.length = 0;
  outcome = { result: "3 mails read; 1 reply waits for approval.", success: true };
  registerAgentRunDriver(async (req) => { started.push(req); return outcome; });
});

afterEach(() => {
  for (const template of store.list()) if (template.personal) store.delete(template.id);
  _resetAgentRunDriverForTest();
});

describe("runScheduledAgentJob", () => {
  it("runs a personal agent's job as that agent and resolves with its report", async () => {
    const agent = personal.createPersonalAgent({ name: "Steve", job: "Manage my email.", chatId: "chat-steve-sched" });
    const sessions: string[] = [];
    const result = await runScheduledAgentJob({ agentId: agent.id, jobId: agent.jobs[0].id }, "ignored: the agent's run reads its own job", { runsIn: (sessionId) => sessions.push(sessionId) });
    expect(result).toMatchObject({ output: "3 mails read; 1 reply waits for approval.", status: "success" });
    expect(started).toHaveLength(1);
    expect(started[0].templateId).toBe(agent.id);
    expect(started[0].parentSessionId).toBe("chat-steve-sched");
    expect(started[0].task).toContain("Manage my email.");
    expect(result.sessionId).toBe(`agent-${started[0].agentId}`);
    expect(sessions).toEqual([result.sessionId]); // a restart counts the job and its op once
    expect(boundAgentOf(result.sessionId!)).toBe(agent.id);
  });

  it("reports a failed run as failed, with its first line as the reason", async () => {
    outcome = { result: "Could not reach the mail server.\nRetried twice.", success: false };
    const agent = personal.createPersonalAgent({ name: "Dotty", job: "Run my social accounts.", chatId: "chat-dotty-sched" });
    const result = await runScheduledAgentJob({ agentId: agent.id, jobId: agent.jobs[0].id }, "");
    expect(result).toMatchObject({ status: "failed", errorMessage: "Could not reach the mail server." });
  });

  it("rejects as a mission does when the agent's provider is not connected, and says so once in the inbox", async () => {
    registerAgentLifecycleEvents({ eventBus: EventBus.getInstance(), pendingMeta: new Map(), persistRow: () => {}, agentRunStore: { save: () => {} }, broadcastAll: () => {} });
    outcome = { result: "not connected", success: false, notConnected: "anthropic" };
    const job = { agentId: "builtin-ceo", projectId: "proj-missing" };
    for (let i = 0; i < 2; i++) await expect(runScheduledAgentJob(job, "Check in.")).rejects.toBeInstanceOf(ProviderNotConnectedError);
    expect(inboxStore().list().map((item) => item.title)).toEqual(["Anthropic Claude isn't connected, so its work is waiting"]);
  });

  it("runs a teammate's heartbeat as that teammate, with the check-in as its task and its own tools", async () => {
    const result = await runScheduledAgentJob({ agentId: "builtin-ceo", projectId: "proj-missing" }, "You are waking up for your scheduled check-in.");
    expect(result.status).toBe("success");
    expect(started[0].templateId).toBe("builtin-ceo");
    expect(started[0].task).toBe("You are waking up for your scheduled check-in.");
    expect(started[0].harnessAuthoredTask).toBe(true);
    expect(started[0].tools).toEqual(store.get("builtin-ceo")!.allowedTools);
    // A teammate is not a personal agent: its run is not bound to one.
    expect(boundAgentOf(result.sessionId!)).toBeUndefined();
  });

  it("throws for an agent or job that is gone, so the scheduler records the failure", () => {
    expect(() => runScheduledAgentJob({ agentId: "tpl-gone", jobId: "job-0000aaaa" }, "")).toThrow(/No such agent/);
    expect(() => runScheduledAgentJob({ agentId: "tpl-gone", projectId: "p" }, "check in")).toThrow(/No agent definition found/);
  });
});
