import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { EventBus } from "../event-bus.js";
import type { AgentTurn, LAXConfig, Session } from "../types.js";
import type { AgentRun, AgentRunStore, AgentTemplateStore } from "../agent-store/index.js";
import type { SessionStore, MemoryIndex } from "../memory/index.js";
import type { SecretsStore } from "../secrets.js";
import type { SecurityLayer } from "../security/index.js";
import type { ToolPolicy } from "../tool-policy/index.js";
import type { IntegrationRegistry } from "../integrations/index.js";
import { registerAgentLifecycleEvents, isOrchestratorChild, agentCompleteChatRow, type PendingAgentMeta } from "./handler-events-agent-result.js";
import { finishedRunResult, registerHandlerEvents } from "./handler-events.js";
import { NOTHING_CHANGED_NOTE } from "../agents/result-guard.js";
import { REPORT_WORDS } from "../agents/report-words.test-helper.js";
import { inboxStore } from "../inbox/index.js";
import { agentBindings } from "../session/agent-binding.js";
import { writeOp } from "../ops/op-store.js";
import type { GlobalFrame } from "../chat-ws/frames.js";
import { setSessionPersister } from "../ops/session-bridge.js";

// Regression (2026-08-30 overnight auto-build): every chunk / retry /
// preflight worker report landed in the user's chat as an assistant
// message because handler-events injected EVERY result whose spawn carried
// a parentSessionId — and the orchestrator threads the user's real chat
// session down to all its children. parentAgentId is the discriminator:
// orchestrator children carry the orchestrator op id, chat-initiated
// agent_spawn never sets it.

const CHAT = "chat-session-1";
const ORCH_OP = "orchestrator-op-77";

function harness() {
  const session: Session = { id: CHAT, title: "Chat", messages: [{ role: "user", content: "hi" }], createdAt: 1, updatedAt: 1 };
  const saved: Session[] = [];
  const runs: AgentRun[] = [];
  const broadcasts: Record<string, unknown>[] = [];
  const pendingMeta = new Map<string, PendingAgentMeta>();
  const sessionStore = { load: (id: string) => (id === CHAT ? session : null), save: (s: Session) => { saved.push(s); } };
  // The chat-row writer (the server's is session-helpers.ts appendAssistantRow).
  const persistRow = (id: string, content: string) => {
    const s = sessionStore.load(id);
    if (!s) return;
    s.messages.push({ role: "assistant", content });
    s.updatedAt = Date.now();
    sessionStore.save(s);
  };
  const agentRunStore = { save: (r: AgentRun) => { runs.push(r); } };
  const broadcastAll = (e: GlobalFrame) => { broadcasts.push(e as unknown as Record<string, unknown>); };
  return { session, saved, runs, broadcasts, pendingMeta, sessionStore, persistRow, agentRunStore, broadcastAll };
}

function spawnEvent(agentId: string, parentAgentId: string | null, parentSessionId: string = CHAT) {
  return { agentId, name: "Researcher", role: "researcher", task: "Find issues", systemPrompt: "", parentSessionId, parentAgentId, templateId: null };
}

const completeOf = (broadcasts: Record<string, unknown>[]) => broadcasts.find(b => b.type === "agent-complete");
const spawnOf = (broadcasts: Record<string, unknown>[]) => broadcasts.find(b => b.type === "agent-spawn");

beforeEach(() => {
  EventBus.removeAllListeners("handler:agent-spawn");
  EventBus.removeAllListeners("handler:agent-result");
});

describe("isOrchestratorChild", () => {
  it("is true only for a non-empty parentAgentId", () => {
    expect(isOrchestratorChild({ parentAgentId: ORCH_OP })).toBe(true);
    expect(isOrchestratorChild({ parentAgentId: null })).toBe(false);
    expect(isOrchestratorChild({ parentAgentId: "" })).toBe(false);
  });
});

describe("agentCompleteChatRow (canonical chat-row format)", () => {
  // Client mirror: buildAgentCompleteRow in public/js/chat-ws-handler-misc.js.
  // test/chat-ws-agent-complete-routing.test.ts asserts byte equality of the
  // two builders over the full matrix; these pin the server side's tri-state.
  it("only success === false reads 'failed' — true and undefined read 'completed'", () => {
    expect(agentCompleteChatRow("W", true, "r")).toBe("**Agent W completed:**\n\nr");
    expect(agentCompleteChatRow("W", undefined, "r")).toBe("**Agent W completed:**\n\nr");
    expect(agentCompleteChatRow("W", false, "r")).toBe("**Agent W failed:**\n\nr");
  });

  it("empty result → null (nothing to persist or render)", () => {
    expect(agentCompleteChatRow("W", true, "")).toBeNull();
    expect(agentCompleteChatRow("W", false, "")).toBeNull();
  });
});

describe("handler:agent-result — orchestrator child (parentAgentId set)", () => {
  it("never injects the report into the parent chat, still persists the AgentRun", async () => {
    const h = harness();
    registerAgentLifecycleEvents({ eventBus: EventBus.getInstance(), ...h });
    await EventBus.emit("handler:agent-spawn", spawnEvent("run-1", ORCH_OP));
    await EventBus.emit("handler:agent-result", { agentId: "run-1", result: "STATUS: done\nDONE_WHEN: met", success: true, tokens: 12 });

    expect(h.session.messages).toHaveLength(1);
    expect(h.saved).toHaveLength(0);
    expect(h.runs).toHaveLength(1);
    expect(h.runs[0]).toMatchObject({ id: "run-1", parentAgentId: ORCH_OP, sessionId: CHAT, status: "succeeded", result: "STATUS: done\nDONE_WHEN: met", tokensUsed: 12 });
    expect(h.pendingMeta.has("run-1")).toBe(false);
  });

  it("stays out of the chat on failure too, and the AgentRun records the failure", async () => {
    const h = harness();
    registerAgentLifecycleEvents({ eventBus: EventBus.getInstance(), ...h });
    await EventBus.emit("handler:agent-spawn", spawnEvent("run-2", ORCH_OP));
    await EventBus.emit("handler:agent-result", { agentId: "run-2", result: "STATUS: blocked", success: false });

    expect(h.session.messages).toHaveLength(1);
    expect(h.saved).toHaveLength(0);
    expect(h.runs[0]).toMatchObject({ status: "failed", error: "STATUS: blocked" });
  });

  it("a system wake (parentAgentId = caller RUN id, no parentSessionId) touches no chat and keeps lineage in the run row", async () => {
    // The agent_wakeup / agent_escalate / issue_update spawn shape: the
    // calling run's id as parentAgentId, sessionId "". Nothing to inject,
    // and the AgentRun row must still record the lineage for History.
    const h = harness();
    registerAgentLifecycleEvents({ eventBus: EventBus.getInstance(), ...h });
    await EventBus.emit("handler:agent-spawn", spawnEvent("run-wake-1", "caller-run-42", ""));
    await EventBus.emit("handler:agent-result", { agentId: "run-wake-1", result: "checked the issue", success: true });

    expect(h.session.messages).toHaveLength(1);
    expect(h.saved).toHaveLength(0);
    expect(h.runs[0]).toMatchObject({ id: "run-wake-1", parentAgentId: "caller-run-42", sessionId: "", status: "succeeded" });
    expect(completeOf(h.broadcasts)).toMatchObject({ sessionId: "", parentAgentId: "caller-run-42" });
  });

  it("broadcasts agent-complete with sessionId + parentAgentId so the client can route/skip", async () => {
    const h = harness();
    registerAgentLifecycleEvents({ eventBus: EventBus.getInstance(), ...h });
    await EventBus.emit("handler:agent-spawn", spawnEvent("run-3", ORCH_OP));
    await EventBus.emit("handler:agent-result", { agentId: "run-3", result: "STATUS: done", success: true });

    expect(completeOf(h.broadcasts)).toMatchObject({ type: "agent-complete", agentId: "run-3", success: true, result: "STATUS: done", name: "Researcher", sessionId: CHAT, parentAgentId: ORCH_OP });
  });
});

describe("handler:agent-result — chat-initiated spawn (parentAgentId null)", () => {
  it("pushes the completed report into the parent chat in the pinned format", async () => {
    const h = harness();
    registerAgentLifecycleEvents({ eventBus: EventBus.getInstance(), ...h });
    await EventBus.emit("handler:agent-spawn", spawnEvent("run-4", null));
    await EventBus.emit("handler:agent-result", { agentId: "run-4", result: "Found 3 issues", success: true });

    expect(h.session.messages).toHaveLength(2);
    expect(h.session.messages[1]).toEqual({ role: "assistant", content: "**Agent Researcher completed:**\n\nFound 3 issues" });
    expect(h.session.updatedAt).toBeGreaterThan(1);
    expect(h.saved).toEqual([h.session]);
    expect(h.runs[0]).toMatchObject({ id: "run-4", parentAgentId: null, sessionId: CHAT, status: "succeeded" });
    expect(completeOf(h.broadcasts)).toMatchObject({ sessionId: CHAT, parentAgentId: null });
  });

  it("keeps the 'failed' label for a failed chat spawn", async () => {
    const h = harness();
    registerAgentLifecycleEvents({ eventBus: EventBus.getInstance(), ...h });
    await EventBus.emit("handler:agent-spawn", spawnEvent("run-5", null));
    await EventBus.emit("handler:agent-result", { agentId: "run-5", result: "Agent timed out", success: false });

    expect(h.session.messages[1]).toEqual({ role: "assistant", content: "**Agent Researcher failed:**\n\nAgent timed out" });
    expect(h.runs[0]).toMatchObject({ status: "failed", error: "Agent timed out" });
  });

  it("success undefined → 'completed' row + status 'succeeded': unknown status is not a failure", async () => {
    const h = harness();
    registerAgentLifecycleEvents({ eventBus: EventBus.getInstance(), ...h });
    await EventBus.emit("handler:agent-spawn", spawnEvent("run-5b", null));
    await EventBus.emit("handler:agent-result", { agentId: "run-5b", result: "Report text" });

    expect(h.session.messages[1]).toEqual({ role: "assistant", content: "**Agent Researcher completed:**\n\nReport text" });
    expect(h.runs[0]).toMatchObject({ status: "succeeded" });
    expect(h.runs[0].error).toBeUndefined();
    // The broadcast must NOT coerce the missing flag — the client maps
    // undefined to succeeded/'completed' itself and tests pin that.
    expect(completeOf(h.broadcasts)).not.toHaveProperty("success", false);
  });

  // The run's status is what its driver reported. A check here used to read
  // the report's last lines for "ask the user" phrases and save the run as
  // failed on a match, whatever the driver said (agents/result-guard.ts).
  it("saves a run its driver called a success as succeeded, whatever its report says", async () => {
    const reports = REPORT_WORDS;
    for (const [i, result] of reports.entries()) {
      const h = harness();
      registerAgentLifecycleEvents({ eventBus: EventBus.getInstance(), ...h });
      await EventBus.emit("handler:agent-spawn", spawnEvent(`run-words-${i}`, null));
      await EventBus.emit("handler:agent-result", { agentId: `run-words-${i}`, result, success: true });
      expect(h.runs[0], result).toMatchObject({ status: "succeeded", result });
      expect(h.runs[0].error, result).toBeUndefined();
      expect(h.session.messages[1]).toEqual({ role: "assistant", content: `**Agent Researcher completed:**\n\n${result}` });
      EventBus.removeAllListeners("handler:agent-spawn");
      EventBus.removeAllListeners("handler:agent-result");
    }
  });

  it("empty result → no chat row persisted (the client mirrors this gate), run still recorded", async () => {
    const h = harness();
    registerAgentLifecycleEvents({ eventBus: EventBus.getInstance(), ...h });
    await EventBus.emit("handler:agent-spawn", spawnEvent("run-5c", null));
    await EventBus.emit("handler:agent-result", { agentId: "run-5c", result: "", success: true });

    expect(h.session.messages).toHaveLength(1);
    expect(h.saved).toHaveLength(0);
    expect(h.runs).toHaveLength(1);
  });

  it("a rename on the result event lands in the persisted row — same name the broadcast carries", async () => {
    // The client renders the broadcast's `name`; persisting spawn-time
    // m.name instead would silently swap the row's bytes on the next
    // hydrate. One name, both surfaces.
    const h = harness();
    registerAgentLifecycleEvents({ eventBus: EventBus.getInstance(), ...h });
    await EventBus.emit("handler:agent-spawn", spawnEvent("run-5d", null));
    await EventBus.emit("handler:agent-result", { agentId: "run-5d", result: "ok", success: true, name: "Renamed Worker" });

    expect(completeOf(h.broadcasts)).toMatchObject({ name: "Renamed Worker" });
    expect(h.session.messages[1]).toEqual({ role: "assistant", content: "**Agent Renamed Worker completed:**\n\nok" });
  });

  it("does not touch any session when the spawn had no parentSessionId", async () => {
    const h = harness();
    registerAgentLifecycleEvents({ eventBus: EventBus.getInstance(), ...h });
    await EventBus.emit("handler:agent-spawn", spawnEvent("run-6", null, ""));
    await EventBus.emit("handler:agent-result", { agentId: "run-6", result: "done", success: true });

    expect(h.saved).toHaveLength(0);
    expect(h.runs[0]).toMatchObject({ sessionId: "" });
    expect(completeOf(h.broadcasts)).toMatchObject({ sessionId: "", parentAgentId: null });
  });
});

describe("finishedRunResult (the driver's verdict on a run that ended)", () => {
  const ended = (committedWork: boolean | undefined): AgentTurn =>
    ({ messages: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, stopReason: "end_turn", committedWork, opId: "op-1" }) as AgentTurn;
  // The reviewer of 2026-12-23: read, glob and grep only, a correct verdict,
  // and "deleted" in its last line. It was reported to its spawner as failed.
  const REVIEW = "verdict: broken\n\n- Whether LookinBody still returns a scan deleted in ScanProgress, which the re-import needs.";
  const READ_ONLY_KIT = ["read", "glob", "grep", "structural_search", "task_list", "task_get", "update_plan"];

  it("a read-only worker's report is a success and reaches its spawner as written", () => {
    expect(finishedRunResult("w", ended(false), REVIEW, READ_ONLY_KIT)).toEqual({ result: REVIEW, success: true, opId: "op-1" });
  });

  it("a worker that holds, or may load, a tool that writes and changed nothing succeeds with the record after its report", () => {
    for (const kit of [[...READ_ONLY_KIT, "write"], [...READ_ONLY_KIT, "bash"], [...READ_ONLY_KIT, "http_request"]]) {
      expect(finishedRunResult("w", ended(false), "Saved the notes. Done.", kit), kit.join()).toEqual({ result: `Saved the notes. Done.\n\n${NOTHING_CHANGED_NOTE}`, success: true, opId: "op-1" });
    }
  });

  it("calls a run that ended on its own a success for every report in the corpus, and one that did not a failure", () => {
    for (const report of REPORT_WORDS) {
      for (const kit of [READ_ONLY_KIT, ["write", "bash"]]) {
        expect(finishedRunResult("w", ended(false), report, kit).success, report.slice(0, 50)).toBe(true);
        expect(finishedRunResult("w", { ...ended(false), stopReason: "max_iterations" } as AgentTurn, report, kit).success, report.slice(0, 50)).toBe(false);
      }
    }
  });

  it("a run that changed something, or whose runner recorded nothing either way, gets its report alone", () => {
    expect(finishedRunResult("w", ended(true), "Saved the notes. Done.", ["write"]).result).toBe("Saved the notes. Done.");
    expect(finishedRunResult("w", ended(undefined), "Saved the notes. Done.", ["write"]).result).toBe("Saved the notes. Done.");
  });

  it("a run that did not finish is the failure, with its reason", () => {
    const cancelled = { ...ended(true), stopReason: "abort" } as AgentTurn;
    expect(finishedRunResult("w", cancelled, "part", ["write"])).toMatchObject({ success: false, result: "[Agent did not finish: the run was cancelled]\n\npart" });
  });
});

describe("handler:agent-spawn broadcast", () => {
  it("always carries parentSessionId + parentAgentId, normalised", async () => {
    const h = harness();
    registerAgentLifecycleEvents({ eventBus: EventBus.getInstance(), ...h });
    await EventBus.emit("handler:agent-spawn", spawnEvent("run-7", ORCH_OP));
    expect(spawnOf(h.broadcasts)).toMatchObject({ type: "agent-spawn", agentId: "run-7", parentSessionId: CHAT, parentAgentId: ORCH_OP, rawName: "Researcher" });

    h.broadcasts.length = 0;
    // An emitter that omits both keys entirely (nothing in the spread).
    await EventBus.emit("handler:agent-spawn", { agentId: "run-8", name: "Researcher", role: "researcher", task: "t" });
    expect(spawnOf(h.broadcasts)).toMatchObject({ agentId: "run-8", parentSessionId: "", parentAgentId: null });
    expect(h.pendingMeta.get("run-8")).toMatchObject({ sessionId: "", parentAgentId: null });
  });

  it("a result with no recorded spawn still broadcasts, with empty routing keys and no persistence", async () => {
    const h = harness();
    registerAgentLifecycleEvents({ eventBus: EventBus.getInstance(), ...h });
    await EventBus.emit("handler:agent-result", { agentId: "ghost", result: "x", success: true });
    expect(completeOf(h.broadcasts)).toMatchObject({ agentId: "ghost", sessionId: "", parentAgentId: null });
    expect(h.runs).toHaveLength(0);
    expect(h.saved).toHaveLength(0);
  });
});

describe("registerHandlerEvents wiring", () => {
  afterEach(() => { EventBus.removeAllListeners(); });

  // The lifecycle listeners were split out of handler-events.ts; this pins
  // that registerHandlerEvents still installs them. Everything the driver
  // needs (config, security, stores…) is only read when a run is dispatched,
  // so empty stand-ins are enough here — no run is dispatched.
  it("installs the spawn/result listeners through the extracted module", async () => {
    const h = harness();
    // registerHandlerEvents writes a report row through the session bridge's persister.
    setSessionPersister(h.persistRow);
    registerHandlerEvents({
      config: {} as LAXConfig,
      dataDir: "/nonexistent",
      sessions: new Map<string, Session>(),
      sessionStore: h.sessionStore as unknown as SessionStore,
      memoryIndex: {} as MemoryIndex,
      secretsStore: {} as SecretsStore,
      security: {} as SecurityLayer,
      toolPolicy: {} as ToolPolicy,
      allAgentTools: [],
      integrations: {} as IntegrationRegistry,
      agentRunStore: h.agentRunStore as unknown as AgentRunStore,
      agentTemplateStore: {} as AgentTemplateStore,
      broadcastAll: h.broadcastAll,
    });
    expect(EventBus.listenerCount("handler:agent-spawn")).toBe(1);
    expect(EventBus.listenerCount("handler:agent-result")).toBe(1);

    await EventBus.emit("handler:agent-spawn", spawnEvent("run-9", ORCH_OP));
    await EventBus.emit("handler:agent-result", { agentId: "run-9", result: "STATUS: done", success: true });
    expect(h.session.messages).toHaveLength(1);
    expect(h.runs).toHaveLength(1);

    await EventBus.emit("handler:agent-spawn", spawnEvent("run-10", null));
    await EventBus.emit("handler:agent-result", { agentId: "run-10", result: "ok", success: true });
    expect(h.session.messages[1]).toEqual({ role: "assistant", content: "**Agent Researcher completed:**\n\nok" });
  });
});

describe("handler:agent-result — the user's inbox", () => {
  const itemFor = (runId: string) => inboxStore().list().filter((i) => i.kind === "job" && i.link?.agentId === runId);

  // Every agent a build's chat spawned, finished or failed, landed in the
  // inbox as well as in the chat that spawned it (2026-12-03).
  it("an agent a chat spawned reports in that chat, not the inbox, finished or failed", async () => {
    const h = harness();
    registerAgentLifecycleEvents({ eventBus: EventBus.getInstance(), ...h });
    await EventBus.emit("handler:agent-spawn", spawnEvent("run-inbox-1", null));
    await EventBus.emit("handler:agent-result", { agentId: "run-inbox-1", result: "could not reach the API", success: false });
    await EventBus.emit("handler:agent-spawn", spawnEvent("run-inbox-1b", null));
    await EventBus.emit("handler:agent-result", { agentId: "run-inbox-1b", result: "checked", success: true });
    expect(itemFor("run-inbox-1")).toEqual([]);
    expect(itemFor("run-inbox-1b")).toEqual([]);
    expect(h.saved.length).toBeGreaterThan(0);
  });

  it("a personal agent's run posts a job item keyed to the run, a failure needing the user", async () => {
    const h = harness();
    registerAgentLifecycleEvents({ eventBus: EventBus.getInstance(), ...h });
    agentBindings().set(CHAT, "agent-steve");
    try {
      await EventBus.emit("handler:agent-spawn", spawnEvent("run-inbox-steve", null));
      await EventBus.emit("handler:agent-result", { agentId: "run-inbox-steve", result: "could not reach the API", success: false });
    } finally {
      agentBindings().unbind(CHAT);
    }
    expect(itemFor("run-inbox-steve")).toEqual([expect.objectContaining({
      needsYou: true, body: "could not reach the API", link: { agentId: "run-inbox-steve", sessionId: CHAT },
    })]);
  });

  it("a finished run's item opens what the run built, resolved from its op", async () => {
    const h = harness();
    registerAgentLifecycleEvents({ eventBus: EventBus.getInstance(), ...h });
    writeOp({ id: "op_hired_app", type: "app_build", status: "succeeded", appUrl: "/apps/hired/" } as never);
    await EventBus.emit("handler:agent-spawn", spawnEvent("run-inbox-app", "caller-run-2", ""));
    await EventBus.emit("handler:agent-result", { agentId: "run-inbox-app", result: "APP_READY: /apps/hired/", success: true, opId: "op_hired_app" });
    expect(itemFor("run-inbox-app")[0]?.link).toEqual({ agentId: "run-inbox-app", url: "/apps/hired/" });
  });

  it("an agent woken by another agent (no chat) reports to the inbox; an orchestrator child inside a chat does not", async () => {
    const h = harness();
    registerAgentLifecycleEvents({ eventBus: EventBus.getInstance(), ...h });
    await EventBus.emit("handler:agent-spawn", spawnEvent("run-inbox-wake", "caller-run-1", ""));
    await EventBus.emit("handler:agent-result", { agentId: "run-inbox-wake", result: "triaged", success: true });
    await EventBus.emit("handler:agent-spawn", spawnEvent("run-inbox-chunk", ORCH_OP));
    await EventBus.emit("handler:agent-result", { agentId: "run-inbox-chunk", result: "STATUS: done", success: true });
    expect(itemFor("run-inbox-wake")).toEqual([expect.objectContaining({ needsYou: false, body: "triaged" })]);
    expect(itemFor("run-inbox-chunk")).toEqual([]);
  });
});
