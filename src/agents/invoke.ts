/**
 * Canonical invocation entrypoint — single door for "start an agent run."
 *
 * Today every other spawn door has either been retired (operations/executor,
 * routes/agents template spawn) or routed through here (agent_spawn tool,
 * delegate tool, auto-build chunk worker). After F1 closes, this
 * function is also where canonical-loop persistence kicks in: every run
 * lands in `~/.lax/operations/<opId>/events.jsonl` and is recoverable, not
 * just chat turns.
 *
 * Flow:
 *   1. Resolve the AgentDefinition (catalog lookup; org/project scoping).
 *   2. Cap tools through the project gate + caller's override.
 *   3. Attach a FieldAgent record in Handler's registry so the legacy
 *      status / cancel / message tools still find the run by id.
 *   4. Emit `handler:agent-spawn` so `server/handler-events.ts`'s UI
 *      broadcaster + pendingMeta capture for AgentRunStore fire.
 *   5. Hand the request to the registered canonical-loop driver
 *      (`agents/runtime.ts`). The driver runs `runAgentViaCanonical`,
 *      producing the persisted op record.
 *   6. When the driver resolves, emit `handler:agent-result` so
 *      chunk-runner.ts, the AgentRunStore subscriber, and the UI
 *      broadcaster observe the terminal state.
 *
 * Returning a RunRef rather than a bare string keeps the door open for
 * queued/deferred invocations later (e.g. budget-checked dispatch) without
 * an API break.
 */

import type { AgentDefinition, AgentModelPin, InvokeOpts, RunRef } from "./types.js";
import type { ReasoningEffort } from "../providers/reasoning-effort.js";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { AgentCatalog } from "./catalog.js";
import { Handler } from "../agency/handler.js";
import { AgentTemplateStore, ProjectStore } from "../agent-store/index.js";
import { ProjectRosterStore } from "../project-rosters.js";
import { sessionModelPins, type ModelPinStore } from "../session/model-pin.js";
import { EventBus } from "../event-bus.js";
import { dispatchAgentRun, type AgentRunDriverRequest, type AgentRunDriverResult } from "./runtime.js";
import { inheritSessionProfile } from "../autonomy/profile-store.js";
import { linkChatWorker } from "../autonomy/chat-profile.js";
import { createLogger } from "../logger.js";
import { withWayOutTools } from "../tools/tool-kits.js";

const logger = createLogger("agents.invoke");

/** Names the roles that do exist, so the caller can retry with one at once
 *  instead of first having to list the catalog. */
export class AgentNotFoundError extends Error {
  constructor(idOrRole: string, roles: readonly string[]) {
    const known = [...new Set(roles)];
    super(known.length
      ? `No agent definition found for "${idOrRole}". Roles you can spawn: ${known.join(", ")}. Pass one of these, or add a new agent with agent_create.`
      : `No agent definition found for "${idOrRole}": the catalog is empty. Add an agent with agent_create first.`);
    this.name = "AgentNotFoundError";
  }
}

/**
 * Spawn an agent run from the canonical catalog.
 *
 * @param idOrRole Canonical agent id ("tpl-..." or "builtin-<role>")
 *                 OR a role slug ("researcher"). Catalog resolves both;
 *                 id wins on ambiguity.
 * @param task     The task the agent should perform.
 * @param opts     Optional parent linkage + tool/name overrides.
 * @throws AgentNotFoundError when the id/role doesn't resolve.
 */
export function invokeAgent(
  idOrRole: string,
  task: string,
  opts: InvokeOpts = {},
): RunRef {
  const catalog = AgentCatalog.getInstance();
  const def = catalog.get(idOrRole, opts.scope);
  if (!def) throw new AgentNotFoundError(idOrRole, catalog.list(opts.scope).map((d) => d.role));
  // One of the user's personal agents runs as itself, whoever asks: in its
  // own chat, under its own tools and rules (agents/personal-runs.ts). Run as
  // a plain worker it would be outside all of that, and out of the user's view.
  if (AgentTemplateStore.getInstance().get(def.id)?.personal) {
    if (!personalRunStarter) throw new Error(`${def.name} is a personal agent, and its runs cannot be started here`);
    return personalRunStarter(def.id, task, opts);
  }
  return invokeDefinition(def, task, opts);
}

/** How a personal agent's run starts (agents/personal-runs.ts registers it):
 *  personal-runs builds on invokeDefinition, so it cannot be imported here. */
export type PersonalRunStarter = (agentId: string, task: string, opts: InvokeOpts) => RunRef;
let personalRunStarter: PersonalRunStarter | null = null;

export function setPersonalRunStarter(next: PersonalRunStarter | null): void {
  personalRunStarter = next;
}

/**
 * Spawn an agent run from an already-resolved definition. Use this when
 * the caller is passing through an AgentDefinition it built inline (e.g.
 * a one-off ad-hoc agent with no catalog entry — operations/executor's
 * phase agents do this).
 *
 * Prefer `invokeAgent(id, ...)` when the agent IS in the catalog — keeps
 * the catalog the source of truth.
 */
export function invokeDefinition(
  def: AgentDefinition,
  task: string,
  opts: InvokeOpts = {},
): RunRef {
  const tools = capTools(applyProjectToolGate(withWayOutTools(def.allowedTools), opts), opts.toolOverride);
  const systemPrompt = def.persona
    ? `${def.systemPrompt}\n\n## Persona\n\n${def.persona}`
    : def.systemPrompt;
  const name = opts.nameOverride ?? def.name;
  // Any definition the template store holds — a user's "tpl-…" or a seeded
  // built-in (builtin-ceo, builtin-manager) — so the run gets its identity
  // block and agent_whoami finds it; a "tpl-" prefix test left the built-in
  // managers knowing only a run id and seeing no team.
  const templateId = AgentTemplateStore.getInstance().get(def.id) ? def.id : undefined;
  const modelOverride = resolveAgentModel(def, opts);
  const reasoningEffort = resolveAgentEffort(opts);

  const { agentId, abortController } = Handler.getInstance().attachExternalRun({
    name,
    role: def.role,
    task,
    systemPrompt,
    tools,
    parentSessionId: opts.parentSessionId,
    parentAgentId: opts.parentAgentId,
    ...(opts.reportsToSpawner ? { reportsToSpawner: true } : {}),
    templateId,
    ...(modelOverride ? { modelPinned: `${modelOverride.provider}/${modelOverride.model}` } : {}),
    // The borrowed runtime session (operations-executor phases pass one) is the
    // bucket this run's tools record taint under (handler-events.ts:
    // runSessionId = req.sessionId ?? agent-<id>). Store it so completion-time
    // taint propagation reads the right bucket instead of re-deriving agent-<id>.
    runSessionId: opts.sessionId,
  });

  // Inherit the parent's per-session autonomy profile (e.g. a cron job pinned
  // to Autonomous) onto this run's auto-minted tool session. Done here, synchronously
  // while the parent override is still live — the run dispatches async, by which
  // point a cron parent may have already cleared its override. The driver tears
  // this down in its finally. Skipped for an explicit opts.sessionId: that's a
  // shared/borrowed session (operation phases) whose lifecycle the caller owns.
  if (!opts.sessionId) inheritSessionProfile(opts.parentSessionId, `agent-${agentId}`);
  // Its chat's own permission setting. A run a call started is linked to that
  // call's session with its other limits (session/passed-on-protections.ts); one the
  // app starts is linked here first, as the app's, whoever's turn runs in the chat.
  if (!opts.sessionId && (opts.harnessAuthoredTask || !opts.delegation?.parentOpId)) linkChatWorker(`agent-${agentId}`, opts.parentSessionId, opts.harnessAuthoredTask);

  EventBus.emit("handler:agent-spawn", {
    agentId,
    name,
    role: def.role,
    task,
    systemPrompt: systemPrompt || "",
    parentSessionId: opts.parentSessionId || "",
    parentAgentId: opts.parentAgentId || null,
    templateId: templateId || null,
  });

  logger.info(`[invoke] ${def.role} "${def.name}" id=${def.id} run=${agentId}`);

  void runAgentViaDriver(
    {
      agentId,
      name,
      role: def.role,
      task,
      systemPrompt,
      tools,
      parentSessionId: opts.parentSessionId,
      parentAgentId: opts.parentAgentId,
      sessionId: opts.sessionId,
      templateId,
      modelOverride,
      reasoningEffort,
      workRoot: opts.workRoot,
      writesOnlyUnder: opts.writesOnlyUnder,
      workDir: opts.workDir,
      touches: opts.touches,
      continueBranch: opts.continueBranch,
      harnessAuthoredTask: opts.harnessAuthoredTask,
      buildWorker: opts.buildWorker,
      buildReviewer: opts.buildReviewer,
      jobRun: opts.jobRun,
      toolReach: opts.toolReach,
      mergeGate: opts.mergeGate,
      delegation: opts.delegation,
      priorMessages: opts.priorMessages,
      keepTranscript: opts.keepTranscript,
    },
    abortController.signal,
  );

  return {
    runId: agentId,
    definition: def,
  };
}

/**
 * Derive the calling RUN's id from a trusted tool-session id.
 *
 * Spawned agents execute tools under the auto-minted session `agent-<runId>`
 * (server/handler-events.ts: runSessionId = req.sessionId ?? `agent-<id>`),
 * so a session-scoped tool call arriving with that prefix was made BY an
 * agent run — and that run is the honest spawn parent for any agent the
 * tool wakes in turn (agent_wakeup, agent_escalate urgency:'high',
 * issue_update's blocked→manager wake). Threading it as
 * InvokeOpts.parentAgentId nests the woken run under its caller in the
 * AGENTS panel + AgentRunStore lineage, and keeps the woken run's report
 * out of chat (isOrchestratorChild in server/handler-events-agent-result.ts
 * — these spawns carry no parentSessionId, so there is nothing to inject
 * either way).
 *
 * Returns undefined for chat sessions (no `agent-` prefix — the human is
 * the caller; the woken run renders as a root, unchanged) and for suffixes
 * the Handler doesn't recognise as a live run (e.g. an operations-phase
 * borrowed session `agent-op-<opId>`, whose suffix is not a FieldAgent id —
 * a fabricated parent would strand the run under a node nothing resolves).
 */
export function callerRunIdFromSession(sessionId: unknown): string | undefined {
  if (typeof sessionId !== "string" || !sessionId.startsWith("agent-")) return undefined;
  const runId = sessionId.slice("agent-".length);
  try {
    const status = Handler.getInstance().getAgentStatus(runId);
    return Array.isArray(status) ? undefined : runId;
  } catch {
    return undefined;
  }
}

/**
 * Event-bridge — translates the canonical-loop driver's terminal outcome
 * into the `handler:agent-result` signal. AgentRunStore.save fires on it
 * in `server/handler-events.ts`; chunk-runner.ts and operations/executor.ts
 * also subscribe.
 *
 * Errors that escape the driver (e.g. no driver registered, infrastructure
 * failure) are converted into a failed result here — the FieldAgent
 * transitions cleanly to `failed` and the AgentRunStore record gets
 * written with an error field, instead of silently hanging.
 */
/**
 * Lifecycle verification primitive — confirms a spawned agent run actually
 * reached a non-failed state, or surfaces the init crash reason.
 *
 * Agent runs do NOT flow through the canonical-loop ops table; they live
 * in Handler's FieldAgent registry. attachExternalRun sets status="working"
 * synchronously, so the literal "did the run start?" check is trivially
 * true. The interesting question is the truthful one for callers: did the
 * void-fired runAgentViaDriver crash during init before producing any
 * tokens? finalizeExternalRun flips status to "failed" on driver throw.
 *
 * Resolution order:
 *   1. Agent already terminal → return immediately.
 *   2. Subscribe to handler:agent-result for this runId, race a timeout.
 *      If success:false fires within the window, the spawn failed init.
 *   3. Timeout → assume still running.
 *
 * Symmetry with awaitOpRunning(opId, timeoutMs).
 */
export type AwaitAgentResult = { running: true } | { running: false; reason: string };

export async function awaitAgentRunning(
  runId: string,
  timeoutMs = 5000,
): Promise<AwaitAgentResult> {
  const handler = Handler.getInstance();
  // Read current status — agent may already be terminal (race against fast
  // driver returns).
  try {
    const status = handler.getAgentStatus(runId) as { status: string };
    if (status.status === "failed") return { running: false, reason: "agent run failed during init" };
    if (status.status === "succeeded") return { running: true }; // already finished — counts as having run
  } catch {
    return { running: false, reason: `agent run ${runId} not found` };
  }

  return new Promise<AwaitAgentResult>((resolve) => {
    let settled = false;
    const finish = (r: AwaitAgentResult) => {
      if (settled) return;
      settled = true;
      EventBus.off("handler:agent-result", onResult);
      clearTimeout(timer);
      resolve(r);
    };
    const onResult = (data: unknown) => {
      const d = data as { agentId: string; success?: boolean; error?: string };
      if (d.agentId !== runId) return;
      // Terminal during the window — only treat as "did not start" if the
      // outcome was failure. A success this fast means the run did execute,
      // just quickly; we accept it. `success === false` is the one failure
      // signal on this event (tri-state contract: omitted means completed),
      // so an undefined success must NOT read as "failed during init".
      if (d.success !== false) { finish({ running: true }); return; }
      finish({ running: false, reason: d.error || "agent run failed during init" });
    };
    EventBus.on("handler:agent-result", onResult);
    const timer = setTimeout(() => finish({ running: true }), timeoutMs);
    timer.unref?.();
  });
}

/** Finished runs' conversations a caller asked to keep (InvokeOpts.keepTranscript),
 *  until it takes them. Bounded: a caller that never takes one does not hold
 *  it for the life of the process. */
const transcripts = new Map<string, ChatCompletionMessageParam[]>();
const MAX_KEPT_TRANSCRIPTS = 16;

function keepTranscript(runId: string, messages: ChatCompletionMessageParam[]): void {
  transcripts.set(runId, messages);
  while (transcripts.size > MAX_KEPT_TRANSCRIPTS) transcripts.delete(transcripts.keys().next().value!);
}

/** The conversation of a finished run started with keepTranscript, once:
 *  pass it as priorMessages to go on with the same worker. */
export function takeRunTranscript(runId: string): ChatCompletionMessageParam[] | undefined {
  const messages = transcripts.get(runId);
  transcripts.delete(runId);
  return messages;
}

async function runAgentViaDriver(req: AgentRunDriverRequest, signal: AbortSignal): Promise<void> {
  const handler = Handler.getInstance();
  let outcome: AgentRunDriverResult;
  try {
    outcome = await dispatchAgentRun(req, signal);
  } catch (e) {
    outcome = { result: (e as Error).message || String(e), success: false };
  }
  handler.finalizeExternalRun(req.agentId, outcome);
  // Kept before the result is announced, so a subscriber can take it at once.
  if (outcome.transcript) keepTranscript(req.agentId, outcome.transcript);

  EventBus.emit("handler:agent-result", {
    agentId: req.agentId,
    result: outcome.result,
    success: outcome.success,
    tokens: outcome.tokens,
    opId: outcome.opId,
    ...(outcome.notConnected ? { notConnected: outcome.notConnected } : {}),
    error: outcome.success ? undefined : outcome.result,
  });
}

/**
 * Apply a tool override. Override must be a SUBSET of the allowed surface
 * (already project-gated) — broader requests are silently capped so a
 * caller can't escalate privileges by asking for tools the role wasn't
 * designed to use.
 */
function capTools(allowed: string[], override: string[] | undefined): string[] {
  if (!override) return [...allowed];
  const allowedSet = new Set(allowed);
  const out = override.filter((t) => allowedSet.has(t));
  if (out.length < override.length) {
    const dropped = override.filter((t) => !allowedSet.has(t));
    logger.warn(`[invoke] tool override dropped (not in allowed surface): ${dropped.join(", ")}`);
  }
  return out;
}

/**
 * Intersect the definition's allowedTools with the project's allowedTools
 * when an org scope is set. A project with no allowedTools (undefined or
 * empty array) means "no project-level restriction" — the definition's
 * full surface stands. This keeps org membership opt-in for tool gating;
 * just being in a project doesn't shrink your tools unless the project
 * owner declared an allowlist.
 */
/**
 * Resolve the effective provider+model pin for one invocation.
 *
 * Chain (first hit wins):
 *   1. opts.modelOverride        — per-run pick (delegation tools)
 *   2. roster.model              — per-project override (set via UI/PATCH)
 *   3. def.defaultModel          — the model the user gave that agent; no
 *                                  built-in ships with one
 *   4. the parent chat's model   — what the user picked in the chat that
 *                                  started the run (session/model-pin.ts),
 *                                  so a build's workers, a skeptic or a
 *                                  spawned helper run on the model on screen
 *   5. undefined                 — fall through to the global default
 *                                  at resolveProvider time.
 *
 * The roster lookup is gated on opts.scope — agents invoked without a
 * project scope (main chat, headless ops) can't have a per-project
 * override, so we skip the store hit. A chat with no pin of its own runs on
 * the global default too, so rung 5 covers it.
 */
export function resolveAgentModel(
  def: AgentDefinition,
  opts: InvokeOpts,
  pins: ModelPinStore = sessionModelPins(),
): AgentModelPin | undefined {
  if (opts.modelOverride) return opts.modelOverride;
  if (opts.onDefaultModel) return undefined;
  if (opts.scope) {
    const roster = ProjectRosterStore.getInstance().get(opts.scope.projectId, def.id);
    if (roster?.model) return roster.model;
  }
  if (def.defaultModel) return def.defaultModel;
  const chat = opts.parentSessionId ? pins.get(opts.parentSessionId) : null;
  return chat ? { provider: chat.provider, model: chat.model } : undefined;
}

/**
 * The think level for one invocation (owner decision 2026-12-13): the level
 * the run's spawner asked for (a plan putting one task at another level), else
 * the level of the chat that started it, whatever model the run is on, so a
 * review the user put on another model still thinks as hard as the chat.
 * Undefined when neither names one: the run then reads the setting the chat
 * itself reads (provider-adapter-factory.ts). Before this, a worker took the
 * chat's model but not its level.
 */
export function resolveAgentEffort(
  opts: InvokeOpts,
  pins: ModelPinStore = sessionModelPins(),
): ReasoningEffort | undefined {
  if (opts.effortOverride) return opts.effortOverride;
  return opts.parentSessionId ? pins.get(opts.parentSessionId)?.effort : undefined;
}

export function applyProjectToolGate(allowed: string[], opts: InvokeOpts): string[] {
  if (!opts.scope) return [...allowed];
  const project = ProjectStore.getInstance().get(opts.scope.projectId);
  if (!project?.allowedTools || project.allowedTools.length === 0) return [...allowed];
  const projectSet = new Set(project.allowedTools);
  const gated = allowed.filter((t) => projectSet.has(t));
  if (gated.length < allowed.length) {
    const dropped = allowed.filter((t) => !projectSet.has(t));
    logger.info(`[invoke] project ${opts.scope.projectId} gate dropped: ${dropped.join(", ")}`);
  }
  return gated;
}
