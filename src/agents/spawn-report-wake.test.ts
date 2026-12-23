// A worker the chat's own agent started reports to that agent: its end is
// named to the chat's wake as asked for by the agent, so the chat is woken to
// act on the report however the run ended. A run the owner or a schedule
// started is not. Live 2026-12-23: a chat sent a reviewer to read its change,
// said it would fix what the review found, and sat idle with the findings
// until the user wrote "go on".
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
  it("a worker the chat's agent spawned by name is the agent's: it finished cleanly and is still named as asked for", async () => {
    const result = await spawn({ agent: "scout", task: "Find three flights to Austin" });
    expect(result.isError).toBeFalsy();
    const runId = runIdIn(result.content);
    await vi.waitFor(() => expect(wakeOf(runId, MAIN_CHAT)).toEqual({ sessionId: MAIN_CHAT, opId: `agent-${runId}`, status: "completed", askedByAgent: true }));
  });

  it("so is a worker spawned by kind", async () => {
    const result = await spawn({ kind: "read-only", task: "Say which file holds the wake rule" });
    expect(result.isError).toBeFalsy();
    const runId = runIdIn(result.content);
    await vi.waitFor(() => expect(wakeOf(runId, MAIN_CHAT)?.askedByAgent).toBe(true));
  });

  it("a personal agent's own run (a job, Run now) reports to the user in its chat, not to an agent", async () => {
    const bobId = personal.createPersonalAgent({ name: "Bob", job: "Manage my email.", chatId: BOB_CHAT }).id;
    const runId = startPersonalAgentRun({ agentId: bobId, task: "check the inbox", appAuthored: true }).runId;
    await vi.waitFor(() => expect(wakeOf(runId, BOB_CHAT)).toBeDefined());
    expect(wakeOf(runId, BOB_CHAT)!.askedByAgent).toBeUndefined();
  });

  it("an agent the chat asked answers the chat's agent, while its own chat is told as for any run of its own", async () => {
    personal.createPersonalAgent({ name: "Bob", job: "Manage my email.", chatId: BOB_CHAT });
    const result = await spawn({ agent: "Bob", task: "Email my wife good night" });
    const runId = runIdIn(result.content);
    await vi.waitFor(() => expect(wakeOf(runId, BOB_CHAT)).toBeDefined());
    expect(wakeOf(runId, BOB_CHAT)!.askedByAgent).toBeUndefined();
    answerAsker(runId, true, "Drafted the email; it waits for your yes.");
    expect(wakeOf(runId, MAIN_CHAT)).toEqual({ sessionId: MAIN_CHAT, opId: `agent-${runId}`, status: "completed", askedByAgent: true });
  });
});
