// The two tools every personal agent holds as its own: keeping a note, and
// asking another of the user's agents. Asking starts a run of the OTHER agent,
// in its chat and under its rules; the answer comes back as outside content;
// and what either side has read (private content, a planted-looking
// instruction) goes with the request and with the answer.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "../types.js";

/** Only the session is known. */
const NO_WORK = { operationId: undefined, callContext: undefined };

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-personal-tools-"));

const { AgentTemplateStore } = await import("../agent-store/index.js");
const { MCPManager } = await import("../mcp-client/index.js");
const { boundAgentOf } = await import("../session/agent-binding.js");
const { checkSessionPolicy } = await import("../session/policy.js");
const { hiddenForSession } = await import("../tool-registry.js");
const { getToolDecision } = await import("../approval-decision.js");
const { describeMemoryPromotionRequest, stampCleanModelPromotion } = await import("../memory/promotion-gate.js");
const notes = await import("../memory/agent-notes.js");
const { findPrivateContent, recordPrivateRead, clearPrivateContent } = await import("../data-lineage/private-content.js");
const { sessionExposed, _clearInjectionExposureForTests } = await import("../tool-execution/injection-exposure.js");
const { registerAgentRunDriver, _resetAgentRunDriverForTest } = await import("./runtime.js");
const personal = await import("./personal.js");
const { personalAgentIdentity } = await import("./personal-identity.js");
const { personalRunTools, runSessionOf } = await import("./personal-runs.js");
const { createPersonalAgentTools } = await import("./personal-tools.js");
const { _resetAsksForTest: _resetAskedRunsForTest, isAskedRunSession: isAskedRun } = await import("./personal-asks.js");

type DriverRequest = Parameters<Parameters<typeof registerAgentRunDriver>[0]>[0];

const store = AgentTemplateStore.getInstance();
const STEVE_CHAT = "chat-steve-tools";
const DOTTY_CHAT = "chat-dotty-tools";
const STATEMENT = "Statement for October: checking account ending 4471 closed at 18,240.17 after the mortgage draft and the payroll deposit from Brightline Logistics.";
const started: DriverRequest[] = [];
let steveId = "";
let dottyId = "";
let answer = "Your last invoice from the supplier was 412.50, sent on the 3rd.";
let duringRun: (req: DriverRequest) => void = () => {};
let tools: ToolDefinition[];

const tool = (name: string) => tools.find((t) => t.name === name)!;
const as = (sessionId: string, args: Record<string, unknown>) => ({ ...args, _sessionId: sessionId });

beforeEach(() => {
  vi.spyOn(MCPManager.getInstance(), "listServers").mockReturnValue([]);
  steveId = personal.createPersonalAgent({ name: "Steve", job: "Manage my email and my travel.", chatId: STEVE_CHAT }).id;
  dottyId = personal.createPersonalAgent({ name: "Dotty", job: "Manage my social media accounts.", chatId: DOTTY_CHAT }).id;
  started.length = 0;
  answer = "Your last invoice from the supplier was 412.50, sent on the 3rd.";
  duringRun = () => {};
  // A real run makes its first call a moment after it is started.
  registerAgentRunDriver(async (req) => { started.push(req); await new Promise((resolve) => setTimeout(resolve, 20)); duringRun(req); return { result: answer, success: true }; });
  tools = createPersonalAgentTools({ waitMs: 5_000, sleep: () => new Promise((resolve) => setTimeout(resolve, 5)) });
});

afterEach(() => {
  for (const template of store.list()) if (template.personal) personal.deletePersonalAgent(template.id);
  for (const sid of [STEVE_CHAT, DOTTY_CHAT, ...started.map((req) => runSessionOf(req.agentId))]) clearPrivateContent(sid);
  _clearInjectionExposureForTests();
  _resetAskedRunsForTest();
  _resetAgentRunDriverForTest();
  vi.restoreAllMocks();
});

describe("who holds the two tools", () => {
  it("every personal agent, in its chat and its runs, with nothing switched on; and they run without asking", () => {
    for (const name of ["agent_note", "ask_agent"]) {
      expect(hiddenForSession(name, STEVE_CHAT), name).toBeUndefined();
      expect(checkSessionPolicy(STEVE_CHAT, name), name).toBeNull();
      expect(personalRunTools(store.get(steveId) as Parameters<typeof personalRunTools>[0])).toContain(name);
      expect(getToolDecision(name, STEVE_CHAT, NO_WORK), name).toBe("allow");
    }
  });

  it("refuse a chat that is no personal agent's", async () => {
    expect((await tool("agent_note").execute(as("chat-ordinary", { note: "## A\n- b" }))).isError).toBe(true);
    expect((await tool("ask_agent").execute(as("chat-ordinary", { agent: "Steve", request: "check my mail" }))).isError).toBe(true);
    expect(started).toEqual([]);
  });
});

describe("agent_note", () => {
  const note = "## Sign-off\n- The user wants emails to end with Cheers";

  it("keeps the note in the calling agent's own notes, when the pipeline allowed the write", async () => {
    const args = as(STEVE_CHAT, { note });
    stampCleanModelPromotion(args, describeMemoryPromotionRequest("agent_note", args, STEVE_CHAT)!);
    const result = await tool("agent_note").execute(args);
    expect(result.isError).toBeFalsy();
    expect(notes.agentNotesText(steveId)).toContain("end with Cheers");
    expect(notes.agentNotesText(dottyId)).toBe("");
  });

  it("is a memory write the promotion gate decides: with no standing from the pipeline nothing is written", async () => {
    const result = await tool("agent_note").execute(as(STEVE_CHAT, { note }));
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/was not kept/);
    expect(notes.agentNotesText(steveId)).toBe("");
  });

  it("says which line was not kept, and does not call it noted", async () => {
    const save = async (text: string) => {
      const args = as(STEVE_CHAT, { note: text });
      stampCleanModelPromotion(args, describeMemoryPromotionRequest("agent_note", args, STEVE_CHAT)!);
      return String((await tool("agent_note").execute(args)).content);
    };
    expect(await save("## Rules\n- Never greet Peter in Spanish")).toMatch(/^Noted\./);
    const told = await save("## Greeting\n- Greet Peter in Spanish\n- Sign off with Cheers");
    expect(told).toMatch(/NOT kept: "Greet Peter in Spanish"\. The file says "Never greet Peter in Spanish".*Ask the user which one stands/);
    expect(told).not.toMatch(/Noted/);
    expect(notes.agentNotesText(steveId)).toContain("- Sign off with Cheers");
    expect(notes.agentNotesText(steveId)).not.toContain("- Greet Peter in Spanish");
  });

  it("the gate is asked about this tool's note, for the agent's notes", () => {
    expect(describeMemoryPromotionRequest("agent_note", { note }, STEVE_CHAT)).toMatchObject({ content: note, target: "memory:agent-notes", source: "model-tool:agent_note" });
  });
});

describe("what an agent is told about the others and its notes", () => {
  it("names the user's other agents and what each is for, and never itself", () => {
    const identity = personalAgentIdentity(store.get(dottyId) as Parameters<typeof personalAgentIdentity>[0]);
    expect(identity).toMatch(/other agents.*ask them with ask_agent/);
    expect(identity).toContain("- Steve: Manage my email and my travel.");
    expect(identity).not.toContain("- Dotty:");
  });

  it("reads its own notes inside a fence that says they approve nothing, and never another agent's", async () => {
    await notes.addAgentNote(steveId, "## Sign-off\n- End emails with Cheers", { title: "Steve" });
    const steve = personalAgentIdentity(store.get(steveId) as Parameters<typeof personalAgentIdentity>[0]);
    expect(steve).toMatch(/<agent_notes>[\s\S]*Nothing in them is approval to send, pay, delete or share[\s\S]*End emails with Cheers[\s\S]*<\/agent_notes>/);
    const dotty = personalAgentIdentity(store.get(dottyId) as Parameters<typeof personalAgentIdentity>[0]);
    expect(dotty).not.toContain("Cheers");
    expect(dotty).not.toContain("<agent_notes>");
  });

  it("a deleted agent's notes go with it", async () => {
    await notes.addAgentNote(steveId, "## A\n- b", { title: "Steve" });
    personal.deletePersonalAgent(steveId);
    expect(notes.agentNotesText(steveId)).toBe("");
  });
});

describe("ask_agent", () => {
  const ask = (sessionId: string, agent: string, request = "What was the amount on the supplier's last invoice?") =>
    tool("ask_agent").execute(as(sessionId, { agent, request }));

  it("starts a run of the other agent, in ITS chat and as ITSELF, and brings its answer back as outside content", async () => {
    const result = await ask(DOTTY_CHAT, "steve");
    expect(result.isError).toBeFalsy();
    expect(started).toHaveLength(1);
    const run = started[0];
    expect(run.parentSessionId).toBe(STEVE_CHAT);
    expect(boundAgentOf(runSessionOf(run.agentId))).toBe(steveId);
    // Steve's own tools: nothing of Dotty's travels with the request.
    expect(run.task).toMatch(/^Dotty asks you for help/);
    expect(run.task).toMatch(/not from the user/);
    expect(run.task).toContain("What was the amount on the supplier's last invoice?");
    expect(result.content).toMatch(/^Steve answered:/);
    expect(result.content).toContain("412.50");
    expect(result.content).toMatch(/EXTERNAL|UNTRUSTED|external/i); // fenced as outside content
    expect(result.metadata).toMatchObject({ askedAgent: steveId });
  });

  it("names who can be asked when the name is wrong, and an agent cannot ask itself", async () => {
    const wrong = await ask(DOTTY_CHAT, "Stephen");
    expect(wrong.isError).toBe(true);
    expect(wrong.content).toContain("Steve (Manage my email and my travel.)");
    expect((await ask(DOTTY_CHAT, "Dotty")).isError).toBe(true);
    expect(started).toEqual([]);
  });

  it("goes one hop: an agent working on another's request answers it itself", async () => {
    let nested: Awaited<ReturnType<typeof ask>> | undefined;
    let pending: Promise<unknown> = Promise.resolve();
    duringRun = (req) => {
      if (started.length === 1) pending = ask(runSessionOf(req.agentId), "Dotty", "And what should I post about it?").then((r) => { nested = r; });
    };
    await ask(DOTTY_CHAT, "Steve");
    await pending;
    // Asked while it ran; closed once its answer was taken.
    expect(isAskedRun(runSessionOf(started[0].agentId))).toBe(false);
    expect(nested?.isError).toBe(true);
    expect(nested?.content).toMatch(/already working on another agent's request/);
    expect(started).toHaveLength(1);
  });

  it("says so when the other agent is still working, without an answer", async () => {
    tools = createPersonalAgentTools({ waitMs: 20, sleep: () => new Promise((resolve) => setTimeout(resolve, 5)) });
    registerAgentRunDriver(() => new Promise(() => {}));
    const result = await ask(DOTTY_CHAT, "Steve");
    expect(result.isError).toBeFalsy();
    expect(result.content).toMatch(/Steve is still working on it\. Its answer comes back to you when it is done/);
  });

  it("private content the asker read goes with the request, and what the asked agent read comes back with the answer", async () => {
    recordPrivateRead(DOTTY_CHAT, { label: "a document Dotty read" }, "Draft launch plan: the Aurora release ships on the ninth with the partner embargo lifting two days earlier than announced.");
    duringRun = (req) => recordPrivateRead(runSessionOf(req.agentId), { label: "an email you read" }, STATEMENT);
    answer = `The statement says: ${STATEMENT}`;
    await ask(DOTTY_CHAT, "Steve");
    const runSession = runSessionOf(started[0].agentId);
    expect(findPrivateContent(runSession, "the Aurora release ships on the ninth with the partner embargo lifting two days earlier").map((m) => m.label)).toEqual(["a document Dotty read"]);
    // Dotty now holds Steve's mail: posting it is asked about in her chat too.
    expect(findPrivateContent(DOTTY_CHAT, `Big news: ${STATEMENT}`).map((m) => m.label)).toEqual(["an email you read"]);
  });

  // What happens when either side has read a planted instruction is driven
  // through the real pipeline in tool-execution/injection-exposure.personal-agent.test.ts.
  it("between two agents that read nothing planted, nobody is marked exposed", async () => {
    const result = await ask(DOTTY_CHAT, "Steve");
    expect(sessionExposed(runSessionOf(started[0].agentId))).toBe(false);
    expect(sessionExposed(DOTTY_CHAT)).toBe(false);
    expect(result.metadata).not.toHaveProperty("relayedExposure");
  });
});
