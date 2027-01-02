// Where no chat has a permission setting of its own, a call that starts work that
// runs later or by itself does what it did before chats could have one: EXPECTED was
// recorded at 7c05f336f, the last commit without that feature, by this file, which
// therefore uses nothing the feature added. Real pipeline, every app setting, on a
// computer with a shell sandbox and on one without: a call nobody is watching may
// start a program only where one confines it (unattended-shell-gate.ts). That is a
// fact of the computer (bubblewrap on Linux, the cage on Windows), so both are set here.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentTemplateStore } from "../agent-store/index.js";
import { agentEscalate } from "../agents/escalate-tool.js";
import { createLeaveNoteTool } from "../agents/leave-note-tool.js";
import { createPersonalAgent, updatePersonalAgent } from "../agents/personal.js";
import { createAgentTools } from "../agents/tools.js";
import { getApprovalManager } from "../approval-manager.js";
import { AGENT_IN_COMMAND, clearSessionProfile, saveProfileName, setSessionProfile, type SettingsProfileName } from "../autonomy/profile-store.js";
import { PROFILE_NAMES } from "../autonomy/profiles.js";
import { getRuntimeConfig } from "../config.js";
import type { CronService } from "../cron/cron-service.js";
import { createCronTools } from "../cron/tools.js";
import { createRoomTools } from "../rooms/room-lead.js";
import { SecurityLayer } from "../security/index.js";
import { _setAgentBindingsForTest } from "../session/agent-binding.js";
import { passOnLimits } from "../session/passed-on-protections.js";
import { acquireTurn, releaseTurn } from "../session/turn-lock.js";
import { OWNER_TURN, recordTurnStarter } from "../session/turn-starter.js";
import { createHttpRequestTool } from "../tools/http-request.js";
import { agentWakeupTool } from "../tools/issue-tools/agent-wakeup.js";
import { processRestartTool, processStartTool } from "../tools/process-tools-defs.js";
import type { ServerEvent, ToolDefinition } from "../types.js";
import type { CallContext } from "./context.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";

const computer = vi.hoisted(() => ({ confined: false }));
vi.mock("../sandbox/index.js", async (original) => {
  const real = await original<typeof import("../sandbox/index.js")>();
  const getSandboxStatus = (): ReturnType<typeof real.getSandboxStatus> => ({
    selectedMode: "guarded", effectiveMode: computer.confined ? "guarded" : "host", confined: computer.confined, proofPending: false,
    unconfinedHostAcknowledged: false, delegatedShellAllowed: true, apiShellAllowed: computer.confined,
  });
  return { ...real, getSandboxStatus, getSandboxMode: () => getSandboxStatus().effectiveMode };
});

const SETTINGS: SettingsProfileName[] = [...PROFILE_NAMES, AGENT_IN_COMMAND];
const JOB = { id: "free", name: "Free", schedule: "1h", prompt: "send it", profile: "Autonomous", enabled: false };
const cron = { list: () => [JOB], get: (id: string) => (id === JOB.id ? JOB : null) } as unknown as CronService;
const mission = (name: string): ToolDefinition => createCronTools(cron).find((tool) => tool.name === name)!;
const plain = (name: string): ToolDefinition => ({ name, description: name, parameters: { type: "object", properties: {} }, execute: async () => ({ content: "" }) });

/** What each is called with; `Invo` is a personal agent in command. */
const CALLS: Record<string, { tool: () => ToolDefinition; args: Record<string, unknown>; real?: true }> = {
  "mission_schedule_create": { tool: () => mission("mission_schedule_create"), args: { name: "New", schedule: "1h", prompt: "send it" } },
  "mission_schedule_create, a name in use": { tool: () => mission("mission_schedule_create"), args: { name: "Free", schedule: "1h", prompt: "send it" } },
  "mission_schedule_update": { tool: () => mission("mission_schedule_update"), args: { id: "free", schedule: "2h" } },
  "mission_schedule_toggle": { tool: () => mission("mission_schedule_toggle"), args: { id: "free" } },
  "agent_spawn": { tool: () => createAgentTools().find((tool) => tool.name === "agent_spawn")!, args: { agent: "Invo", task: "send it", when_done: "tell_user" } },
  "leave_note": { tool: () => createLeaveNoteTool(() => ({ runSession: "agent-note" })), args: { agent: "Invo", note: "send it" }, real: true },
  "leave_note, urgent": { tool: () => createLeaveNoteTool(() => ({ runSession: "agent-note" })), args: { agent: "Invo", note: "send it", urgent: true }, real: true },
  "room_ask": { tool: () => createRoomTools(() => ({}) as never).find((tool) => tool.name === "room_ask")!, args: { agents: ["Invo"], request: "send it" } },
  "agent_escalate": { tool: () => agentEscalate, args: { to: "Invo", context: "send it", urgency: "high" } },
  "agent_wakeup": { tool: () => agentWakeupTool, args: { issueId: "i", targetAgentId: "Invo", message: "send it" } },
  "process_start": { tool: () => processStartTool, args: { command: "node server.js", keep_running: true } },
  "process_restart": { tool: () => processRestartTool, args: { session_id: "s", command: "node server.js", keep_running: true } },
  "autopilot_start": { tool: () => plain("autopilot_start"), args: {} },
  "self_edit": { tool: () => plain("self_edit"), args: {} },
  "run_build_plan": { tool: () => plain("run_build_plan"), args: {} },
  "build_plan_resume": { tool: () => plain("build_plan_resume"), args: {} },
  "a change sent to the app's server": { tool: () => createHttpRequestTool(), args: { method: "POST", url: `http://127.0.0.1:${getRuntimeConfig().port}/api/cron`, body: "{}" } },
};

const CHAT = "chat-untouched", WORKER = "agent-untouched", RUN = "cron-untouched-1";
const CALLERS: Record<string, { sessionId: string; callContext: CallContext }> = {
  "the chat": { sessionId: CHAT, callContext: "local" },
  "the chat, nobody there": { sessionId: CHAT, callContext: "api" },
  "its worker": { sessionId: WORKER, callContext: "delegated" },
  "a job on Normal": { sessionId: RUN, callContext: "cron" },
};

/** By call and caller, one letter for each of SETTINGS: it ran, ran after a card, or was held.
 *  Where nothing confines the shell. */
const EXPECTED: Record<string, Record<string, string>> = {
  "mission_schedule_create": { "the chat": "crrrrr", "the chat, nobody there": "hrrrrr", "its worker": "hrrrrr", "a job on Normal": "hhhhhh" },
  "mission_schedule_create, a name in use": { "the chat": "crrrrr", "the chat, nobody there": "hrrrrr", "its worker": "hrrrrr", "a job on Normal": "hhhhhh" },
  "mission_schedule_update": { "the chat": "crrrrr", "the chat, nobody there": "hrrrrr", "its worker": "hrrrrr", "a job on Normal": "hhhhhh" },
  "mission_schedule_toggle": { "the chat": "crrrrr", "the chat, nobody there": "hrrrrr", "its worker": "hrrrrr", "a job on Normal": "hhhhhh" },
  "agent_spawn": { "the chat": "crrrrr", "the chat, nobody there": "hrrrrr", "its worker": "hrrrrr", "a job on Normal": "rrrrrr" },
  "leave_note": { "the chat": "rrrrrr", "the chat, nobody there": "rrrrrr", "its worker": "rrrrrr", "a job on Normal": "rrrrrr" },
  "leave_note, urgent": { "the chat": "rrrrrr", "the chat, nobody there": "rrrrrr", "its worker": "rrrrrr", "a job on Normal": "rrrrrr" },
  "room_ask": { "the chat": "rrrrrr", "the chat, nobody there": "rrrrrr", "its worker": "rrrrrr", "a job on Normal": "rrrrrr" },
  "agent_escalate": { "the chat": "crrrrr", "the chat, nobody there": "hrrrrr", "its worker": "hrrrrr", "a job on Normal": "rrrrrr" },
  "agent_wakeup": { "the chat": "crrrrr", "the chat, nobody there": "hrrrrr", "its worker": "hrrrrr", "a job on Normal": "rrrrrr" },
  "process_start": { "the chat": "crrrrr", "the chat, nobody there": "hhhhhh", "its worker": "hhhhhh", "a job on Normal": "hhhhhh" },
  "process_restart": { "the chat": "hcrrrr", "the chat, nobody there": "hhhhhh", "its worker": "hhhhhh", "a job on Normal": "hhhhhh" },
  "autopilot_start": { "the chat": "crrrrr", "the chat, nobody there": "hrrrrr", "its worker": "hrrrrr", "a job on Normal": "rrrrrr" },
  "self_edit": { "the chat": "hcrrrr", "the chat, nobody there": "hhrrrr", "its worker": "hhrrrr", "a job on Normal": "hhhhhh" },
  "run_build_plan": { "the chat": "crrrrr", "the chat, nobody there": "hrrrrr", "its worker": "hrrrrr", "a job on Normal": "rrrrrr" },
  "build_plan_resume": { "the chat": "crrrrr", "the chat, nobody there": "hrrrrr", "its worker": "hrrrrr", "a job on Normal": "rrrrrr" },
  "a change sent to the app's server": { "the chat": "cccccr", "the chat, nobody there": "hhhhhh", "its worker": "hhhhhh", "a job on Normal": "hhhhhh" },
};

/** What differs where a sandbox confines the shell. */
const EXPECTED_CONFINED: typeof EXPECTED = {
  ...EXPECTED,
  "process_start": { ...EXPECTED["process_start"], "the chat, nobody there": "hrrrrr" },
  "process_restart": { ...EXPECTED["process_restart"], "the chat, nobody there": "hhrrrr" },
};

let dir: string;
const prev = process.env.LAX_DATA_DIR;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-untouched-"));
  process.env.LAX_DATA_DIR = dir;
  AgentTemplateStore._resetForTest();
  _setAgentBindingsForTest(null);
  acquireTurn(CHAT, new AbortController());
  recordTurnStarter(CHAT, OWNER_TURN);
  setSessionProfile(RUN, "Normal", "a-job");
  passOnLimits(CHAT, WORKER, "worker");
});
afterEach(() => {
  releaseTurn(CHAT);
  clearSessionProfile(RUN);
  _setAgentBindingsForTest(null);
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

it.each([
  { where: "where nothing confines the shell", confined: false, expected: EXPECTED },
  { where: "where a sandbox confines the shell", confined: true, expected: EXPECTED_CONFINED },
])("every such call, by every caller, under every app setting, $where", async ({ confined, expected }) => {
  computer.confined = confined;
  const agent = createPersonalAgent({ name: "Invo", job: "sends invoices", chatId: "chat-invo" });
  updatePersonalAgent(agent.id, { inCommand: true });
  const was: typeof EXPECTED = {};
  let n = 0;
  for (const setting of SETTINGS) {
    saveProfileName("Developer", true);
    saveProfileName(setting, true);
    for (const [what, { tool: make, args, real }] of Object.entries(CALLS)) for (const [caller, { sessionId, callContext }] of Object.entries(CALLERS)) {
      let ran = false, asked = false;
      const tool = make();
      const onEvent = (e: ServerEvent): void => {
        if (e.type !== "approval_requested") return;
        asked = true;
        getApprovalManager().resolveApproval(e.approvalId, true);
      };
      const marked: ToolDefinition = { ...tool, execute: async (...given) => { const result = real ? await tool.execute(...given) : { content: "ok" }; ran = !result.isError; return result; } };
      await dispatchOne({ id: `u-${++n}`, name: tool.name, args }, { toolMap: new Map([[tool.name, marked]]), security: new SecurityLayer(dir, "workspace"), sessionId, callContext, onEvent });
      (was[what] ??= {})[caller] = (was[what][caller] ?? "") + (!ran ? "h" : asked ? "c" : "r");
    }
  }
  expect(was).toEqual(expected);
}, 120_000);
