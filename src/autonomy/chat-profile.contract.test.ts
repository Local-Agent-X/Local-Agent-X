// What a chat's own permission setting rests on, read off the code: who can start
// a turn, every door by which words or work reach a chat or a run, every door that
// ties a worker to its chat, and every reader of the app's setting. A new one fails
// here until it says how a chat's setting bears on it (chat-profile.ts).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { invokeDefinition } from "../agents/invoke.js";
import { getActiveProfile } from "../approval-decision.js";
import { createHandlerTools } from "../agency/handler-tools.js";
import { Handler } from "../agency/handler.js";
import { adoptAgentRun } from "../canonical-loop/index.js";
import { writeOp } from "../ops/op-store.js";
import { trackOpForSession } from "../ops/session-bridge.js";
import { opRedirectTool } from "../ops/tools/op-redirect.js";
import type { Op } from "../ops/types.js";
import type { TurnStarter } from "../session/turn-starter.js";
import { _setAgentBindingsForTest, agentBindings } from "../session/agent-binding.js";
import { acquireTurn, releaseTurn } from "../session/turn-lock.js";
import { OWNER_TURN, recordTurnStarter } from "../session/turn-starter.js";
import type { CallContext } from "../tool-execution/context.js";
import { _resetChatProfilesForTest, linkChatWorker, setChatChoice, unlinkChatWorker } from "./chat-profile.js";
import { saveProfileName } from "./profile-store.js";

const SRC = join(process.cwd(), "src");
const sources = readdirSync(SRC, { recursive: true, encoding: "utf-8" })
  .map((path) => path.replaceAll("\\", "/"))
  .filter((path) => path.endsWith(".ts") && !path.endsWith(".test.ts") && !path.endsWith(".d.ts") && !path.includes("test-helper"))
  .map((path) => ({ path, text: readFileSync(join(SRC, path), "utf-8").replaceAll("\r\n", "\n") }));

/** The files that use one of `names` in code: a call, or handing it on; not a comment, an import or its own declaration. */
const usersOf = (...names: string[]): string[] => Object.keys(usesOf(...names)).sort();

/** The same, with how often each does. */
function usesOf(...names: string[]): Record<string, number> {
  const used = new RegExp(`\\b(${names.join("|")})\\b`, "g");
  const declares = new RegExp(`\\bfunction (${names.join("|")})\\b`);
  const counted = sources.map(({ path, text }) => [path, text.replace(/^(import|export) (type )?\{[^}]*\} from .*$/gm, "").split("\n")
    .filter((line) => !/^\s*(\*|\/\*)/.test(line) && !declares.test(line))
    .reduce((sum, line) => sum + (line.replace(/(^|\s)\/\/.*$/, "").match(used)?.length ?? 0), 0)] as const);
  return Object.fromEntries(counted.filter(([, count]) => count > 0));
}
const named = (table: Record<string, string>): string[] => Object.keys(table).sort();
const textOf = (path: string): string => sources.find((source) => source.path === path)!.text;

describe("who can start a turn", () => {
  // Typed by what the code has: a new kind of either does not compile until it is here,
  // and each rule is a row of the matrix in chat-profile.test.ts.
  const STARTERS: Record<TurnStarter["who"], string> = {
    owner: "the owner's message: its choice", app: "a message the app posted: its choice", other: "an MCP caller's turn: ignored",
  };
  const CONTEXTS: Record<CallContext, string> = {
    local: "the owner's message: its choice", api: "the owner's turn on the Claude CLI: its choice",
    delegated: "a worker its turn started: its choice", cron: "a scheduled job: ignored",
  };
  it("each kind of starter and of call has its row in the matrix", () => {
    const matrix = readFileSync(join(SRC, "autonomy/chat-profile.test.ts"), "utf-8");
    for (const row of [...Object.values(STARTERS), ...Object.values(CONTEXTS)]) {
      const [origin, rule] = row.split(": ");
      expect(matrix, row).toContain(`"${origin}": { rule: "${rule}"`);
    }
  });

  it("each door that runs one is known, with who it says started it", () => {
    expect(usersOf("runChatTurn", "recordTurnStarter")).toEqual(named({
      "routes/chat.ts": "the chat route: the owner, or the agent calling it itself (chatRouteStarter)",
      "routes/chat/run-chat-turn/event-wiring.ts": "records what the caller said, with the channel; nothing said is the app",
      "routes/chat/run-chat-turn/orchestrator.ts": "the turn itself",
      "server/caller-turn.ts": "another Agent X or an app: someone else",
      "server/inbound-channel-runner.ts": "a messaging channel, the owner over it or someone else: recorded with the channel, so the choice is not for it",
      "server/lifecycle.ts": "the chat handler: the owner's typed message, else the app's",
      "server/voice-turn-guard.ts": "the owner's spoken message",
    }));
  });
});

describe("how words and work reach a chat or a run", () => {
  /** `guard`: what keeps the work from running looser there, in that file or the one named. */
  const DOORS: Record<string, { what: string; guard?: [file: string, call: string] }> = {
    "agency/handler-tools.ts": { what: "an agent's words to a run", guard: ["agency/handler-tools.ts", "looserThereRefusal("] },
    "agency/handler.ts": { what: "delivers what handler-tools.ts and the owner's own controls send" },
    "agency/orchestrator-wake.ts": { what: "the app's own list of what happened in a project, in one-line names and paths: nobody's task" },
    "auto-build/advisor/lead-chat.ts": { what: "a build asks the chat it was started from" },
    "auto-build/continue-cut-off-turn.ts": { what: "the same chat's turn, cut off by a restart" },
    "chat-ws/agent-controls.ts": { what: "the owner's words, typed on a run's card" },
    "chat-ws/app-message.ts": { what: "sends what its callers, listed here, compose" },
    "chat-ws/inject-router.ts": { what: "the owner's message while a turn runs" },
    "chat-ws/message-router.ts": { what: "the owner's message" },
    "ops/op-report-wake.ts": { what: "a chat's own background op ended" },
    "ops/tools/op-redirect.ts": { what: "an agent's words to an op", guard: ["ops/tools/op-redirect.ts", "looserThereRefusal("] },
    "routes/agents/history.ts": { what: "the owner's words, from the run's page" },
    "routes/inbox.ts": { what: "the owner's reply" },
    "routes/chat/run-chat-turn/slash-interceptors.ts": { what: "the same chat's command reports back" },
    "session/assigned-turn.ts": { what: "one chat's task for another", guard: ["agency/work-assign-tool.ts", "handOverRefusal("] },
    "session/collab-run.ts": { what: "a collab's step in a member chat", guard: ["session/collab-run.ts", "holdToOrigin("] },
    "session/linked-chat.ts": { what: "the first turn of a chat another one offered", guard: ["session/start-linked-chat.ts", "passOnLimits("] },
    "tools/browser-tools/human-check-handoff.ts": { what: "the same chat goes on after the user's check" },
    "tools/browser-tools/user-hold-gate.ts": { what: "the same chat goes on after the user gave the browser back" },
  };
  const calls = ["getChatHandler", "sendAppMessageWhenIdle", "pushInject", "messageAgent", "redirectAgent", "opRedirect", "opRedirectOnce"];
  const OWN: Record<string, string> = {
    "bridge-control.ts": "a channel's words into the turn that channel started",
  };

  it("every door is known, and one that carries a chat's work to another is guarded", () => {
    expect(usersOf(...calls)).toEqual([...Object.keys(DOORS), ...Object.keys(OWN)].sort());
    for (const [door, { guard }] of Object.entries(DOORS)) if (guard) expect(textOf(guard[0]), door).toContain(guard[1]);
    expect(usersOf("deliverAssignedTask", "runAssignedTurn").filter((file) => file !== "session/assigned-turn.ts")).toEqual(["agency/work-assign-tool.ts"]);
    expect(usersOf("runLinkedChat")).toEqual(["session/start-linked-chat.ts"]);
  });

  it("every door that ties a worker to its chat is known", () => {
    expect(usersOf("linkChatWorker")).toEqual(named({
      "agents/invoke.ts": "an agent's run started from a chat, or by the app (byTheApp)",
      "ops/tools/shared.ts": "a background op, while the turn that submits it runs",
      "routes/chat/delegation-handoff.ts": "a message handed to a worker, while its turn runs",
      "session/passed-on-protections.ts": "every other: with the limits a run takes from the session that started it",
    }));
    expect(usersOf("adoptAgentRun", "bindDelegatedSessionLineage")).toEqual(named({
      "canonical-loop/agent-runner/runtime-surface.ts": "a delegated op's session, as it is set up",
      "canonical-loop/delegated-session-lineage.ts": "both, and a container's",
      "server/handler-events.ts": "an agent's run, before its first step",
    }));
  });

  it("the app's setting is read for a call only where its chat's is asked first", () => {
    // With how often each reads it: one more in a file that is known here is looked at too.
    const READERS: Record<string, [uses: number, what: string]> = {
      "approval-decision.ts": [2, "getActiveProfile, after chatProfileFor"],
      "autonomy/agent-in-command.ts": [2, "whether the mode is on, which a chat's choice turns off for it"],
      "autonomy/chat-profile.ts": [12, "what a choice, and work handed on, is measured by"],
      "autonomy/later-work.ts": [2, "what a job or a build runs under, beside the chat that starts it"],
      "autonomy/profile-store.ts": [3, "keeps it, and a job's own"],
      "cron/tools.ts": [2, "what a job with no profile of its own runs under, for the card"],
      "routes/settings/chat-profile.ts": [4, "shows it beside the chat's, and tells the windows its name"],
      "routes/settings/system.ts": [4, "shows and sets it"],
      "tool-execution/approved-call.ts": [3, "what a call was approved under, then chatProfileFor"],
      "tool-execution/later-work-gate.ts": [3, "what the work a call starts runs under, for the card"],
      "tool-execution/own-server-change-gate.ts": [1, "the same, for what a route starts"],
      "tool-execution/deferred-call.ts": [1, "what a waiting call is kept with: chatProfileFor, else the job's own"],
    };
    const uses = usesOf("loadProfileName", "loadAutonomyRulesProfile", "getSessionProfile", "sessionProfilePin", "appProfile", "underAppSetting");
    expect(uses).toEqual(Object.fromEntries(Object.entries(READERS).map(([file, [count]]) => [file, count])));
    for (const file of ["approval-decision.ts", "autonomy/agent-in-command.ts", "tool-execution/approved-call.ts", "tool-execution/deferred-call.ts"]) expect(textOf(file), file).toContain("chatProfileFor(");
  });
});

describe("an agent's words to another chat's run", () => {
  let dir: string;
  const prev = process.env.LAX_DATA_DIR;
  const HERE = "chat-contract-here", THERE = "chat-contract-there";
  const runs: string[] = [];
  const handler = Handler.getInstance();
  const tool = (name: string) => createHandlerTools().find((t) => t.name === name)!;
  const message = (run: string, from: string) => tool("agent_message").execute({ agent_id: run, message: "delete the old folder", _sessionId: from });
  const redirect = (run: string, from: string) => tool("agent_redirect").execute({ agent_id: run, instruction: "delete the old folder", _sessionId: from });
  function runOf(chat: string): string {
    const { agentId } = handler.attachExternalRun({ name: "Worker", role: "worker", task: "t", systemPrompt: "", tools: [], parentSessionId: chat } as never);
    runs.push(agentId);
    linkChatWorker(`agent-${agentId}`, chat);
    return agentId;
  }
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lax-chat-profile-contract-"));
    process.env.LAX_DATA_DIR = dir;
    _resetChatProfilesForTest();
    saveProfileName("Safe");
    setChatChoice(THERE, "Autonomous");
    for (const id of [HERE, THERE]) { acquireTurn(id, new AbortController()); recordTurnStarter(id, OWNER_TURN); }
  });
  afterEach(() => {
    for (const id of runs.splice(0)) handler.cancelAgent(id);
    for (const id of [HERE, THERE]) releaseTurn(id);
    _resetChatProfilesForTest();
    if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  });

  it("are refused where the run may do more unasked, though this chat only follows the app's setting", async () => {
    const run = runOf(THERE);
    for (const say of [message, redirect]) {
      const refused = await say(run, HERE);
      expect([refused.isError, refused.content]).toEqual([true, expect.stringContaining("without asking that this chat asks the user about first")]);
      expect((await say(run, THERE)).isError).toBeUndefined();
      expect((await say(runOf(HERE), HERE)).isError).toBeUndefined();
    }
  });

  it("to a finished one are too: it would go on for the chat it reported to", async () => {
    const run = runOf(THERE);
    handler.finalizeExternalRun(run, { result: "done", success: true });
    unlinkChatWorker(`agent-${run}`); // as its driver does (server/handler-events.ts)
    expect((await message(run, HERE)).content).toContain("without asking that this chat asks the user about first");
  });

  it("a run a build starts is the app's, whoever's turn runs in the chat as it starts", () => {
    const start = { parentSessionId: THERE, harnessAuthoredTask: true, delegation: { parentOpId: "build-contract" } };
    const { runId } = invokeDefinition({ id: "chunk", name: "Chunk", role: "worker", systemPrompt: "", allowedTools: [] } as never, "build it", start as never);
    runs.push(runId);
    const release = adoptAgentRun(`agent-${runId}`, start);
    trackOpForSession("op_contract_build", `agent-${runId}`);
    expect(getActiveProfile(`agent-${runId}`, { operationId: "op_contract_build", callContext: "delegated" }).name).toBe("Safe");
    release();
  });

  it("from a personal agent to its own worker, found again after a restart, arrive, whatever a chat was set to", async () => {
    const op = (id: string, over: Partial<Op>): void => writeOp({
      id, type: "freeform", task: "t", contextPack: {}, lane: "build", retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [1] },
      ownerId: "local-user", visibility: "private", status: "running", createdAt: new Date().toISOString(), attemptCount: 0, ...over,
    } as unknown as Op);
    saveProfileName("Power");
    _setAgentBindingsForTest(null);
    agentBindings().set("chat-contract-invo", "agent-invo");
    agentBindings().setRun("agent-contract-run", "agent-invo");
    try {
      op("op_contract_turn", { sessionId: "chat-contract-invo" });
      op("op_contract_worker", { parentOpId: "op_contract_turn" });
      // A run of it that the chat on Autonomous asked for, with a worker of its own.
      op("op_contract_there", { sessionId: THERE });
      op("op_contract_run", { sessionId: "agent-contract-run", parentOpId: "op_contract_there" });
      op("op_contract_run_worker", { parentOpId: "op_contract_run" });
      _resetChatProfilesForTest(); // no link outlives the process
      const say = (id: string, from: string) => opRedirectTool.execute({ op_id: id, instruction: "delete the old folder", _sessionId: from });
      expect((await say("op_contract_run_worker", "agent-contract-run")).content).not.toContain("without asking");
      expect((await say("op_contract_run_worker", "chat-contract-invo")).content).toContain("without asking");
      for (const choice of ["Autonomous", null] as const) {
        setChatChoice(THERE, choice);
        expect((await say("op_contract_worker", "chat-contract-invo")).content).not.toContain("without asking");
      }
    } finally { _setAgentBindingsForTest(null); }
  });

  it("to an op are too", async () => {
    const id = "op_contract_there";
    writeOp({
      id, type: "freeform", task: "t", contextPack: {}, lane: "build", retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [1] },
      ownerId: "local-user", visibility: "private", status: "running", createdAt: new Date().toISOString(), attemptCount: 0,
    } as unknown as Op);
    linkChatWorker(id, THERE);
    const say = (from: string) => opRedirectTool.execute({ op_id: id, instruction: "delete the old folder", _sessionId: from });
    expect((await say(HERE)).content).toContain("without asking that this chat asks the user about first");
    expect((await say(THERE)).content).not.toContain("without asking");
  });
});
