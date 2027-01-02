// Agent Handler -- Master agent that stays responsive and delegates all field work
//
// Layout:
//   - handler.ts          — Handler singleton class + lifecycle
//   - handler-types.ts    — FieldAgent / FieldAgentStatus / SpawnConfig
//   - handler-tools.ts    — createHandlerTools() — public ToolDefinition factory
//   - handler-status.ts   — buildAgentStatus() — FieldAgent → status projection

import { EventBus } from "../event-bus.js";
import { AgencyMessageBus } from "./message-bus.js";
import { appendTraceEvent } from "../agents/run-trace.js";
import { chatHasOtherWorkersRunning, pushCompletionToParent } from "./handler-completion.js";
import { pushInject } from "../agent-loop/inject-queue.js";
import { isTerminalCanonicalState, opPause, opResume, opTakeWordsFrom } from "../canonical-loop/index.js";
import { readOp } from "../ops/op-store.js";
import { listOpsForSession } from "../ops/session-bridge.js";
import type { Op } from "../ops/types.js";
import type { RootStarter } from "../ops/op-starter.js";
import { createLogger } from "../logger.js";
import { formatAgentDisplayName } from "./agent-display-name.js";
import { registerRunNameProbe, registerRunningWorkersProbe, registerSpawnerProbe } from "./running-workers.js";

const logger = createLogger("agency.handler");
import type {
  AgentUpdateCallback,
  FieldAgent,
  FieldAgentStatus,
  SpawnConfig,
} from "./handler-types.js";

export type {
  AgentUpdateCallback,
  FieldAgent,
  FieldAgentStatus,
} from "./handler-types.js";
export { createHandlerTools } from "./handler-tools.js";
import { buildAgentStatus, describeAgentStep, noteAgentNow } from "./handler-status.js";
import { OP_TYPE } from "../ops/op-types.js";

// -- Helpers ----------------------------------------------------------------

let idCounter = 0;
function uid(prefix: string): string {
  return `${prefix}-${++idCounter}-${Date.now().toString(36)}`;
}

// -- Handler (singleton) --------------------------------------------------

let singleton: Handler | null = null;

const RETIRE_DELAY_MS = 5 * 60 * 1000; // terminal run stays LIVE this long
const MAX_RETIRED_RUNS = 100;

export class Handler {
  private agents = new Map<string, FieldAgent>();
  /** Terminal runs evicted from the live registry, kept (bounded FIFO) so
   *  agent_output/agent_status stay answerable by run id after the 5-min GC:
   *  a parent returning later must get the result, not "Agent not found". */
  private retired = new Map<string, FieldAgent>();
  private messageBus: AgencyMessageBus;
  private updateCallbacks: AgentUpdateCallback[] = [];
  /** Current parent session ID — set by the server before each chat turn */
  public currentSessionId: string = "";

  constructor() {
    this.messageBus = new AgencyMessageBus();
    registerRunningWorkersProbe((parentSessionId) => this.hasRunningWorkersFor(parentSessionId));
    registerSpawnerProbe((runSessionId) => this.spawnerOf(runSessionId));
    registerRunNameProbe((runSessionId) => this.runNamed(runSessionId));
  }

  static getInstance(): Handler {
    if (!singleton) {
      singleton = new Handler();
    }
    return singleton;
  }

  static resetInstance(): void {
    if (singleton) {
      for (const [id] of singleton.agents) {
        singleton.cancelAgent(id);
      }
    }
    singleton = null;
  }

  // -- Attach externally-driven run ----------------------------------------

  /**
   * Register a FieldAgent record for a run that's executed by a driver
   * outside the Handler (today: canonical-loop via `agents/runtime.ts`).
   *
   * Mints the agent id, populates the in-memory registry, subscribes to the
   * agency message bus, and hands the caller the AbortController so the
   * legacy `cancelAgent` path keeps working. The caller owns the run
   * itself and must call `finalizeExternalRun` when terminal.
   *
   * Does NOT emit `handler:agent-spawn` — the caller emits it after
   * attaching so broadcast ordering stays predictable (spawn → run →
   * result).
   */
  attachExternalRun(config: SpawnConfig): { agentId: string; abortController: AbortController } {
    const agentId = uid("field-agent");
    const ac = new AbortController();
    const displayName = formatAgentDisplayName({
      name: config.name,
      role: config.role,
      task: config.task,
    });
    const agent: FieldAgent = {
      id: agentId,
      name: displayName,
      role: config.role,
      status: "working",
      systemPrompt: config.systemPrompt ?? "",
      tools: config.tools ?? [],
      currentTask: config.task,
      output: [],
      startedAt: Date.now(),
      tokensUsed: 0,
      messageQueue: [],
      templateId: config.templateId,
      parentSessionId: config.parentSessionId || "",
      ...(config.parentAgentId ? { parentAgentId: config.parentAgentId } : {}),
      ...(config.reportsToSpawner ? { reportsToSpawner: true } : {}),
      runSessionId: config.runSessionId,
      ...(config.modelPinned ? { modelPinned: config.modelPinned } : {}),
      toolCalls: 0,
      abortController: ac,
    };
    this.agents.set(agentId, agent);
    // Bridge the agency message bus into the canonical loop's inject queue.
    // The bus delivers inter-agent messages (request-info / share-context),
    // but a canonically-driven run never reads agent.messageQueue — that field
    // was dead. The run's continue-gate DOES drain the inject queue keyed on
    // its session id (agent.runSessionId ?? agent-<id>, the same formula the
    // driver uses), so push there to actually reach the running agent. We keep
    // messageQueue updated too for any status reader that inspects it.
    this.messageBus.subscribe(agentId, (msg) => {
      if (msg.type === "request-info" || msg.type === "share-context") {
        const payload = String(msg.payload);
        agent.messageQueue.push(payload);
        try {
          const sessionId = agent.runSessionId ?? `agent-${agent.id}`;
          void import("../agent-loop/inject-queue.js").then(({ pushInject }) => {
            pushInject(sessionId, payload);
          });
        } catch (e) {
          logger.warn(`[handler] inject bridge failed for ${agentId}: ${(e as Error).message}`);
        }
      }
    });
    appendTraceEvent(agentId, {
      type: "run_start",
      runId: agentId,
      ts: agent.startedAt,
      role: agent.role,
      task: agent.currentTask || "",
    });
    return { agentId, abortController: ac };
  }

  /**
   * Mark an externally-driven run terminal. Caller (invokeDefinition's
   * driver callback) supplies the outcome; we update FieldAgent status,
   * append the result to output, notify subscribers, and schedule the
   * map entry for cleanup after 5 minutes.
   */
  finalizeExternalRun(
    agentId: string,
    outcome: { result: string; success: boolean; tokens?: number },
  ): void {
    const agent = this.agents.get(agentId);
    if (!agent) return;
    agent.result = outcome.result;
    agent.tokensUsed += outcome.tokens ?? 0;
    const othersRunning = chatHasOtherWorkersRunning(this.agents.values(), agent);
    if (outcome.success) {
      agent.status = "succeeded";
      agent.output.push(outcome.result);
      this.notifyUpdate(agentId, { type: "complete", data: outcome.result });
      pushCompletionToParent(agent, "succeeded", outcome.result, othersRunning);
    } else {
      agent.status = "failed";
      agent.output.push(`[error] ${outcome.result}`);
      this.notifyUpdate(agentId, { type: "error", data: outcome.result });
      pushCompletionToParent(agent, "failed", outcome.result, othersRunning);
    }
    appendTraceEvent(agentId, {
      type: "run_end",
      runId: agentId,
      ts: Date.now(),
      status: agent.status,
      tokensUsed: agent.tokensUsed || undefined,
    });
    setTimeout(() => {
      const a = this.agents.get(agentId);
      if (a && (a.status === "succeeded" || a.status === "failed")) {
        this.messageBus.unsubscribe(agentId);
        this.agents.delete(agentId);
        this.retire(a);
      }
    }, RETIRE_DELAY_MS);
  }

  /** Keep a terminal run's readable record past the live-map GC. Drops
   *  run-scoped handles and evicts oldest-first past the cap. */
  private retire(agent: FieldAgent): void {
    agent.abortController = undefined;
    agent.streamCallback = undefined;
    this.retired.set(agent.id, agent);
    for (const oldest of this.retired.keys()) {
      if (this.retired.size <= MAX_RETIRED_RUNS) break;
      this.retired.delete(oldest);
    }
  }

  // -- Redirect -------------------------------------------------------------

  /** `from`: who started the work the instruction comes from (null for the
   *  owner's), as ops/delegation.ts delegatingStarter answers it. */
  redirectAgent(agentId: string, newInstruction: string, from: RootStarter): void {
    const agent = this.runTakingWords(agentId, "a redirect");
    this.takeWordsFrom(agent, from);

    // Deliver the redirect to the RUNNING canonical worker via the inject
    // queue — the same primitive main-chat uses for mid-turn user messages,
    // and the same bucket the message-bus bridge (attachExternalRun) and the
    // worker's drain (drainInjectsIntoTurn, gated on opConsumesInjects →
    // true for agent_spawn) both key on: runSessionId when borrowed, else
    // agent-<id>. The old agent.messageQueue.push reached nothing — a
    // canonically-driven run never reads that field, so redirects were silently
    // dropped and the sub-agent kept running its original task.
    const sessionId = agent.runSessionId ?? `agent-${agent.id}`;
    pushInject(sessionId, newInstruction);

    // currentTask + output still feed the AGENTS sidebar / agent_status /
    // history readers, so keep them in sync with the new instruction.
    agent.currentTask = newInstruction;
    agent.output.push(`[redirect] ${newInstruction}`);

    this.notifyUpdate(agentId, { type: "status", data: `Redirected: ${newInstruction}` });

    EventBus.emit("handler:agent-redirect", {
      agentId,
      newInstruction,
    });
  }

  /** The run, if it can still read words put to it. A finished run's loop has
   *  stopped, so a message or redirect queued for it is read by nothing; that
   *  used to report success. Say it finished and what to do instead. */
  private runTakingWords(agentId: string, what: string): FieldAgent {
    const live = this.agents.get(agentId);
    if (live && live.status !== "succeeded" && live.status !== "failed") return live;
    const done = live ?? this.retired.get(agentId);
    if (!done) throw new Error(`Agent ${agentId} not found`);
    throw new Error(
      `Run ${agentId} has finished (${done.status}), so ${what} would reach nothing. ` +
      `Read what it found with agent_output, then agent_spawn a fresh worker with those findings in its brief.`,
    );
  }

  // -- Pause / Resume -------------------------------------------------------

  /** The canonical op driving this run. agent_spawn ops are tracked under the
   *  run's session (handler-events.ts: runSessionId ?? agent-<id>), the same
   *  bucket redirect/inject use; delegated children an agent submits share
   *  the session but carry their own op type. */
  private liveOpForAgent(agent: FieldAgent): Op | null {
    const sessionId = agent.runSessionId ?? `agent-${agent.id}`;
    for (const id of listOpsForSession(sessionId)) {
      const op = readOp(id);
      const state = op?.canonical?.state;
      if (op?.type === OP_TYPE.agentSpawn && state && !isTerminalCanonicalState(state)) return op;
    }
    return null;
  }

  /** Pause lands at the op's next turn boundary (after the in-flight tool
   *  dispatch commits) — the canonical loop's own soft pause, not a flag. */
  pauseAgent(agentId: string): void {
    const agent = this.agents.get(agentId);
    if (!agent) throw new Error(`Agent ${agentId} not found`);
    const op = this.liveOpForAgent(agent);
    if (!op) throw new Error(`Agent ${agentId} has no running operation to pause`);
    const result = opPause(op.id, `agent_pause:${agentId}`);
    if (!result.ok) throw new Error(result.message);

    agent.status = "waiting";
    agent.output.push("[paused]");

    this.notifyUpdate(agentId, { type: "status", data: "paused" });
  }

  resumeAgent(agentId: string): void {
    const agent = this.agents.get(agentId);
    if (!agent) throw new Error(`Agent ${agentId} not found`);
    const op = this.liveOpForAgent(agent);
    if (!op) throw new Error(`Agent ${agentId} has no operation to resume`);
    const result = opResume(op.id, `agent_resume:${agentId}`);
    if (!result.ok) throw new Error(result.message);

    agent.status = "working";
    agent.output.push("[resumed]");

    this.notifyUpdate(agentId, { type: "status", data: "resumed" });
  }

  // -- Cancel ---------------------------------------------------------------

  /** `why` is how the run's result says it ended ("Agent stopped: <why>"). */
  cancelAgent(agentId: string, why = "it was cancelled"): void {
    const agent = this.agents.get(agentId);
    if (!agent) return;

    if (agent.abortController) {
      agent.abortController.abort(why);
    }

    agent.status = "failed";
    agent.output.push("[cancelled]");
    this.messageBus.unsubscribe(agentId);

    this.notifyUpdate(agentId, { type: "status", data: "cancelled" });
  }

  // -- Status / Output ------------------------------------------------------

  /** Does a run this chat spawned (not an orchestrator's worker) still run?
   *  Its end wakes the chat (handler-completion.ts), so the chat is waiting on
   *  it, not stopping early. */
  hasRunningWorkersFor(parentSessionId: string): boolean {
    for (const a of this.agents.values()) {
      if (a.parentSessionId === parentSessionId && !a.parentAgentId && a.status !== "succeeded" && a.status !== "failed") return true;
    }
    return false;
  }

  /** The name of the run in `runSessionId` (running-workers.ts runNameOfSession).
   *  An ended run still names its own session, which was never anyone else's;
   *  a session it borrowed is its owner's again once the run has ended. */
  private runNamed(runSessionId: string): string | undefined {
    for (const agent of this.agents.values()) {
      if ((agent.runSessionId ?? `agent-${agent.id}`) === runSessionId) return agent.name;
    }
    for (const agent of this.retired.values()) {
      if (!agent.runSessionId && `agent-${agent.id}` === runSessionId) return agent.name;
    }
    return undefined;
  }

  /** The session that spawned the run whose own session this is (running-workers.ts chatOfSession). */
  private spawnerOf(runSessionId: string): string | undefined {
    const run = [...this.agents.values()].find((a) => !a.runSessionId && `agent-${a.id}` === runSessionId);
    return run?.parentSessionId || undefined;
  }

  getAgentStatus(agentId?: string): FieldAgentStatus | FieldAgentStatus[] {
    if (agentId) {
      const agent = this.agents.get(agentId) ?? this.retired.get(agentId);
      if (!agent) throw new Error(`Agent ${agentId} not found`);
      return buildAgentStatus(agent);
    }
    return [...this.agents.values()].map((a) => buildAgentStatus(a));
  }

  /** The session a run's tools run as (handler-events.ts). */
  sessionOfRun(agentId: string): string {
    return (this.agents.get(agentId) ?? this.retired.get(agentId))?.runSessionId ?? `agent-${agentId}`;
  }

  getAgentOutput(agentId: string): string[] {
    const agent = this.agents.get(agentId) ?? this.retired.get(agentId);
    if (!agent) throw new Error(`Agent ${agentId} not found`);
    return [...agent.output];
  }

  /** Wait for all agents spawned by a parent session to finish, return their results */
  async waitForSessionAgents(parentSessionId: string, timeoutMs = 300_000): Promise<string[]> {
    const started = Date.now();
    const deadline = started + timeoutMs; // Infinity: until they end
    const results: string[] = [];
    let sawChildren = false;
    while (Date.now() < deadline) {
      const children = [...this.agents.values()].filter(a => a.parentSessionId === parentSessionId);
      if (children.length > 0) sawChildren = true;
      // Only exit-on-zero if we already saw children (they all finished and were cleaned up)
      // or we've been waiting 30s with nothing spawning (no delegation happened)
      if (children.length === 0) {
        if (sawChildren) break;
        if (Date.now() - started > 30_000) break;
        await new Promise(r => setTimeout(r, 2000));
        continue;
      }
      const allDone = children.every(a => a.status === "succeeded" || a.status === "failed");
      if (allDone) {
        for (const child of children) {
          if (child.result) results.push(child.result);
        }
        break;
      }
      await new Promise(r => setTimeout(r, 3000)); // Poll every 3s
    }
    return results;
  }

  // -- Subscriptions --------------------------------------------------------

  onAgentUpdate(callback: AgentUpdateCallback): void {
    this.updateCallbacks.push(callback);
  }

  // -- Message --------------------------------------------------------------

  /** `from`: who started the work the message comes from (null for the
   *  owner's), as ops/delegation.ts delegatingStarter answers it. */
  messageAgent(agentId: string, message: string, from: RootStarter): void {
    const agent = this.runTakingWords(agentId, "a message");
    this.takeWordsFrom(agent, from);

    agent.messageQueue.push(message);
    agent.output.push(`[message-in] ${message}`);

    this.messageBus.send("handler", agentId, "share-context", message);

    this.notifyUpdate(agentId, { type: "output", data: message });
  }

  // -- Private --------------------------------------------------------------

  /** Words from work someone other than the owner started (a person on a
   *  bridge, another Agent X, an app on this computer) make the run theirs
   *  from then on, before it reads them: each op of the run is marked
   *  (canonical-loop opTakeWordsFrom), so a call only the owner's work may
   *  make, another Agent X's tool among them, is refused in it as in their
   *  own work (tool-execution/who-asked.ts). Words that cannot be put on
   *  record that way are not passed on. */
  private takeWordsFrom(agent: FieldAgent, from: RootStarter): void {
    if (from === null) return;
    const opIds = listOpsForSession(agent.runSessionId ?? `agent-${agent.id}`);
    if (opIds.length === 0) throw new Error(`Agent ${agent.id} has no running operation to take words from work someone else started`);
    for (const opId of opIds) {
      const refused = opTakeWordsFrom(opId, from);
      if (refused) throw new Error(refused);
    }
  }

  /** Record one tool call of an externally-driven run. Called by the
   *  canonical-loop driver on each tool_start (server/handler-events.ts).
   *  buildStatus derives the live progress percentage from the counter — the
   *  only signal that actually moves during an external run — and the output
   *  log's `[tool] name...` lines are what the cron status route lists as a
   *  sub-agent's recentTools. No-op if the run was already GC'd. */
  noteAgentActivity(agentId: string, toolName?: string): void {
    const agent = this.agents.get(agentId);
    if (!agent) return;
    agent.toolCalls = (agent.toolCalls ?? 0) + 1;
    if (toolName) agent.output.push(`[tool] ${toolName}...`);
    noteAgentNow(agent, "tool", toolName, Date.now());
    this.announceNow(agent);
  }

  /** The provider and model the run's requests go to, as its driver resolved
   *  them: what agent_status tells its spawner (handler-status.ts). */
  noteAgentModel(agentId: string, model: string): void {
    const agent = this.agents.get(agentId);
    if (agent) agent.model = model;
  }

  /** The run is over and its work is being checked before it merges (handler-status.ts). */
  noteAgentMerging(agentId: string): void {
    const agent = this.agents.get(agentId);
    if (!agent) return;
    noteAgentNow(agent, "merging", undefined, Date.now());
    this.announceNow(agent);
  }

  /** The run's turn is with its model, or its model is writing a tool call (handler-status.ts). */
  noteAgentModelWork(agentId: string, writing: string | undefined): void {
    const agent = this.agents.get(agentId);
    if (!agent) return;
    noteAgentNow(agent, writing === undefined ? "model" : "writing", writing, Date.now());
    this.announceNow(agent);
  }

  /** Tell the chat that started the run what it is doing now, when that changed:
   *  the phone shows spawned workers from this line (server/handler-events.ts). */
  private announceNow(agent: FieldAgent): void {
    const line = agent.nowDoing ? describeAgentStep(agent.nowDoing) : undefined;
    if (!line || line === agent.nowLine || !agent.parentSessionId) return;
    agent.nowLine = line;
    void EventBus.emit("handler:agent-now", { agentId: agent.id, sessionId: agent.parentSessionId, line });
  }


  private notifyUpdate(
    agentId: string,
    update: { type: "output" | "status" | "complete" | "error"; data: string }
  ): void {
    for (const cb of this.updateCallbacks) {
      cb(agentId, update);
    }
  }

}
