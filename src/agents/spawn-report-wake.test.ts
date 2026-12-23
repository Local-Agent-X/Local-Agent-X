// A worker the chat's own agent started and said it will act on reports to
// that agent: its end is named to the chat's wake as asked for by the agent,
// so the chat is woken to act on the report however the run ended. A worker
// whose report is the answer for the user is not, and neither is a run the
// owner or a schedule started. Live 2026-12-23: a chat sent a reviewer to read
// its change, said it would fix what the review found, and sat idle with the
// findings until the user wrote "go on".
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "../types.js";

interface Wake { sessionId: string; opId: string; status: string; askedByAgent?: boolean }
const { woken } = vi.hoisted(() => ({ woken: [] as Wake[] }));
vi.mock("../ops/op-report-wake.js", () => {
  const record = (sessionId: string, op: Omit<Wake, "sessionId">) => { woken.push({ sessionId, opId: op.opId, status: op.status, askedByAgent: op.askedByAgent }); };
  return { wakeChatForEndedOp: record, noteEndedOp: record, announceEndedOp: record };
});

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-spawn-report-wake-"));

const { AgentTemplateStore } = await import("../agent-store/index.js");
const { MCPManager } = await import("../mcp-client/index.js");
const { registerAgentRunDriver, _resetAgentRunDriverForTest } = await import("./runtime.js");
const personal = await import("./personal.js");
const { startAskedPersonalRun, startPersonalAgentRun } = await import("./personal-runs.js");
const { setPersonalRunStarter } = await import("./invoke.js");
const { createAgentTools } = await import("./tools.js");
const { answerAsker, _resetAsksForTest } = await import("./personal-asks.js");

const store = AgentTemplateStore.getInstance();
const MAIN_CHAT = "chat-main-wake";
const BOB_CHAT = "chat-bob-wake";
let tools: ToolDefinition[];
let scoutId = "";

const spawn = (args: Record<string, unknown>) => tools.find((t) => t.name === "agent_spawn")!.execute({ ...args, _sessionId: MAIN_CHAT });
const wakeOf = (runId: string, sessionId: string) => woken.find((w) => w.opId === `agent-${runId}` && w.sessionId === sessionId);
const runIdIn = (content: string) => /(field-agent-[\w-]+)/.exec(content)![1];

beforeEach(() => {
  vi.spyOn(MCPManager.getInstance(), "listServers").mockReturnValue([]);
  woken.length = 0;
  setPersonalRunStarter(startAskedPersonalRun);
  scoutId = store.create({ name: "Scout", role: "scout", description: "Researches things.", systemPrompt: "Research.", allowedTools: ["web_search"] }).id;
  registerAgentRunDriver(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); return { result: "Verdict: changes needed.", success: true }; });
  tools = createAgentTools();
});

afterEach(() => {
  for (const template of store.list()) if (template.personal) personal.deletePersonalAgent(template.id);
  store.delete(scoutId);
  _resetAsksForTest();
  _resetAgentRunDriverForTest();
  vi.restoreAllMocks();
});

describe("who a finished run's report is for", () => {
  it("a worker the agent will act on is the agent's: it finished cleanly and is still named as asked for", async () => {
    const result = await spawn({ agent: "scout", task: "Find three flights to Austin", when_done: "wake_me" });
    expect(result.isError).toBeFalsy();
    const runId = runIdIn(result.content);
    await vi.waitFor(() => expect(wakeOf(runId, MAIN_CHAT)).toEqual({ sessionId: MAIN_CHAT, opId: `agent-${runId}`, status: "completed", askedByAgent: true }));
  });

  it("so is a worker spawned by kind", async () => {
    const result = await spawn({ kind: "read-only", task: "Say which file holds the wake rule", when_done: "wake_me" });
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain("you are called with its report");
    const runId = runIdIn(result.content);
    await vi.waitFor(() => expect(wakeOf(runId, MAIN_CHAT)?.askedByAgent).toBe(true));
  });

  it("a worker whose report is the answer for the user is not: its clean finish carries no mark, so no model call follows", async () => {
    const result = await spawn({ kind: "read-only", task: "Say which file holds the wake rule", when_done: "tell_user" });
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain("you are not called again for it");
    const runId = runIdIn(result.content);
    await vi.waitFor(() => expect(wakeOf(runId, MAIN_CHAT)).toBeDefined());
    expect(wakeOf(runId, MAIN_CHAT)).toEqual({ sessionId: MAIN_CHAT, opId: `agent-${runId}`, status: "completed", askedByAgent: undefined });
  });

  it("the agent has to say which: a spawn that does not is refused and starts nothing", async () => {
    for (const when_done of [undefined, "", "later"]) {
      const result = await spawn({ kind: "read-only", task: "Say which file holds the wake rule", when_done });
      expect(result.isError).toBe(true);
      expect(result.content).toContain("when_done must be `wake_me`");
    }
    expect(woken).toEqual([]);
    const schema = tools.find((t) => t.name === "agent_spawn")!.parameters as { required: string[]; properties: Record<string, { enum?: string[] }> };
    expect(schema.required).toContain("when_done");
    expect(schema.properties.when_done!.enum).toEqual(["wake_me", "tell_user"]);
  });

  it("a personal agent's own run (a job, Run now) reports to the user in its chat, not to an agent", async () => {
    const bobId = personal.createPersonalAgent({ name: "Bob", job: "Manage my email.", chatId: BOB_CHAT }).id;
    const runId = startPersonalAgentRun({ agentId: bobId, task: "check the inbox", appAuthored: true }).runId;
    await vi.waitFor(() => expect(wakeOf(runId, BOB_CHAT)).toBeDefined());
    expect(wakeOf(runId, BOB_CHAT)!.askedByAgent).toBeUndefined();
  });

  it("an agent the chat asked answers the chat's agent, while its own chat is told as for any run of its own", async () => {
    personal.createPersonalAgent({ name: "Bob", job: "Manage my email.", chatId: BOB_CHAT });
    const result = await spawn({ agent: "Bob", task: "Email my wife good night", when_done: "wake_me" });
    const runId = runIdIn(result.content);
    await vi.waitFor(() => expect(wakeOf(runId, BOB_CHAT)).toBeDefined());
    expect(wakeOf(runId, BOB_CHAT)!.askedByAgent).toBeUndefined();
    answerAsker(runId, true, "Drafted the email; it waits for your yes.");
    expect(wakeOf(runId, MAIN_CHAT)).toEqual({ sessionId: MAIN_CHAT, opId: `agent-${runId}`, status: "completed", askedByAgent: true });
  });
});
