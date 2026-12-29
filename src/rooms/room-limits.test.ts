// An agent @mentioned in a room works under the room's limits as well as its own
// chat's, on the room's model when the room is private; its own chat's hold
// whenever another agent starts it, and not on its schedule. The real start, spawn
// door and stores; the driver only adopts the run, as the server's does first.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, expect, it } from "vitest";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-room-limits-"));

const { invokeAgent } = await import("../agents/invoke.js");
const { createPersonalAgent } = await import("../agents/personal.js");
const { runSessionOf, startForNote, startPersonalAgentRun } = await import("../agents/personal-runs.js");
const { delegationFrom } = await import("../ops/delegation.js");
const { registerAgentRunDriver, _resetAgentRunDriverForTest } = await import("../agents/runtime.js");
const { adoptAgentRun } = await import("../canonical-loop/index.js");
const { isEnforcedPlanMode, setEnforcedPlanMode } = await import("../canonical-loop/public/plan-ledger.js");
const { sessionModelPins } = await import("../session/model-pin.js");
const { checkSessionPolicy, getSessionPolicy, hasToolLimit, setSessionAllowedTools, setSessionPolicy } = await import("../session/policy.js");
const { isPrivateSession, markSessionPrivate } = await import("../session/private-session.js");
const { roomRunDeps } = await import("./room-message.js");
import type { Room } from "./room-store.js";

const agent = createPersonalAgent({ name: "Invo", job: "Invoices.", chatId: "chat-invo-room" });
let model: string | undefined;
beforeEach(() => {
  registerAgentRunDriver(async (req) => { model = req.modelOverride?.model; adoptAgentRun(`agent-${req.agentId}`, req); return { result: "ok", success: true }; });
});
afterAll(() => { _resetAgentRunDriverForTest(); });

/** The user's mention, or another agent's, which carries no calling turn either. */
function mentionedIn(chatId: string, byAgent = false): string {
  const deps = roomRunDeps();
  return deps.runSession(deps.start({ id: "r", chatId, title: "Shop", members: [agent.id], helpers: [] } as unknown as Room, agent.id, "Write it down.", byAgent).runId);
}

it.each([["the user", false], ["another agent", true]])("mentioned by %s in a private, read-only room, it is under both", (_name, byAgent) => {
  markSessionPrivate("chat-room-limited");
  sessionModelPins().set("chat-room-limited", { provider: "local", model: "qwen" });
  setSessionPolicy("chat-room-limited", "read-only");
  const run = mentionedIn("chat-room-limited", byAgent);
  expect([isPrivateSession(run), getSessionPolicy(run).preset, model]).toEqual([true, "read-only", "qwen"]);
});

it("keeps the stricter of the room's and its own chat's", () => {
  setSessionPolicy("chat-invo-room", "read-only");
  setSessionPolicy("chat-room-secure", "high-security");
  setEnforcedPlanMode("chat-room-secure", true);
  const run = mentionedIn("chat-room-secure");
  expect([getSessionPolicy(run).preset, isEnforcedPlanMode(run)]).toEqual(["read-only", true]);
  setSessionPolicy("chat-invo-room", "default");
});

it("is under its own chat's when any other agent starts it, and not on its own schedule", () => {
  setSessionPolicy("chat-invo-room", "read-only");
  try {
    const ids = {
      mentioned: mentionedIn("chat-room-ordinary", true),
      noted: startForNote(agent.id, "Read your note.", delegationFrom("chat-other"), "chat-other").runSession,
      spawned: runSessionOf(invokeAgent(agent.id, "Check it.", { parentSessionId: "chat-other", delegation: delegationFrom("chat-other") }).runId),
      woken: runSessionOf(invokeAgent(agent.id, "Check it.", { delegation: delegationFrom("chat-other") }).runId),
      scheduled: runSessionOf(startPersonalAgentRun({ agentId: agent.id, jobId: agent.jobs[0].id, appAuthored: true }).runId),
    };
    expect(Object.fromEntries(Object.entries(ids).map(([how, id]) => [how, getSessionPolicy(id).preset])))
      .toEqual({ mentioned: "read-only", noted: "read-only", spawned: "read-only", woken: "read-only", scheduled: "default" });
  } finally { setSessionPolicy("chat-invo-room", "default"); }
});

it("started by a job with a tool limit, by any door, does its own work with its own tools, under the job's other limits", async () => {
  const [JOB, op] = ["cron-room-limits", "op_room_limits"];
  const { writeOp } = await import("../ops/op-store.js");
  const startedFrom = (sessionId: string, opId: string) => {
    writeOp({ id: opId, type: "scheduled_mission", lane: "background", status: "running", task: "x", sessionId, canonical: { sessionId, state: "running" } } as never);
    return delegationFrom(sessionId, opId);
  };
  setSessionAllowedTools(JOB, new Set(["web_search", "leave_note", "agent_spawn"]));
  setEnforcedPlanMode(JOB, true);
  const delegation = startedFrom(JOB, op);
  const deps = roomRunDeps();
  const room = { id: "r", chatId: JOB, title: "Shop", members: [agent.id], helpers: [] } as unknown as Room;
  const ids = {
    spawned: runSessionOf(invokeAgent(agent.id, "Check it.", { parentSessionId: JOB, delegation }).runId),
    woken: runSessionOf(invokeAgent(agent.id, "Check it.", { delegation }).runId),
    asked: runSessionOf(startPersonalAgentRun({ agentId: agent.id, task: "Check it.", appAuthored: true, askedBy: { sessionId: JOB, label: "Another agent", waits: true }, delegation }).runId),
    mentioned: deps.runSession(deps.start(room, agent.id, "Check it.", true, delegation).runId),
    noted: startForNote(agent.id, "Read your note.", delegation, JOB).runSession,
  };
  for (const [how, id] of Object.entries(ids)) {
    expect([hasToolLimit(id), checkSessionPolicy(id, "agent_note", {}), isEnforcedPlanMode(id)], how).toEqual([false, null, true]);
  }
  const helper = (parentSessionId: string, by: typeof delegation) => runSessionOf(invokeAgent("researcher", "Look it up.", { parentSessionId, delegation: by }).runId);
  expect(checkSessionPolicy(helper(ids.spawned, startedFrom(ids.spawned, "op_room_agent")), "read", {})).toBeNull();
  // The job's own worker, which the driver here never releases, is held to the list.
  expect(checkSessionPolicy(helper(JOB, delegation), "read", {})).toContain("not in allowed list");
});

it("in a private room with no model picked, runs on the user's default instead of its cloud model, and keeps a local one", () => {
  markSessionPrivate("chat-room-unpinned");
  const modelWith = (provider: "anthropic" | "local") => {
    sessionModelPins().set("chat-invo-room", { provider, model: `own-${provider}` });
    mentionedIn("chat-room-unpinned");
    const there = model;
    mentionedIn("chat-room-ordinary");
    return [there, model];
  };
  try {
    expect(modelWith("anthropic")).toEqual([undefined, "own-anthropic"]);
    expect(modelWith("local")).toEqual(["own-local", "own-local"]);
  } finally { sessionModelPins().clear("chat-invo-room"); }
});

it("is under none in an ordinary room", () => {
  const run = mentionedIn("chat-room-ordinary");
  expect([isPrivateSession(run), getSessionPolicy(run).preset, isEnforcedPlanMode(run), model]).toEqual([false, "default", false, undefined]);
});
