// Pure FieldAgent → FieldAgentStatus projection — split out of handler.ts,
// like handler-types/handler-tools.
import type { AgentNow, FieldAgent, FieldAgentStatus } from "./handler-types.js";

/**
 * Record what a run is in the middle of. A model call that goes on to write
 * a tool call keeps the time its call began, so "3m into this reply" is true.
 */
export function noteAgentNow(agent: FieldAgent, what: AgentNow["what"], tool: string | undefined, at: number): void {
  const prior = agent.nowDoing;
  const sameStretch = what === "writing" && prior && (prior.what === "model" || prior.what === "writing");
  agent.nowDoing = { what, ...(tool ? { tool } : {}), since: sameStretch ? prior.since : at, heardAt: at };
}

function span(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

/** What a run is doing, as the line a live view adds when it changes (the
 *  phone's worker Activity). No durations: the view stamps its own time. */
export function describeAgentStep(n: AgentNow): string {
  if (n.what === "merging") return "checking its work before merging it (tests and review)";
  if (n.what === "tool") return `running ${n.tool ?? "a tool"}`;
  if (n.what === "writing") return `its model is writing a ${n.tool || "tool"} call`;
  return "waiting on its model's reply";
}

/**
 * What a running agent is doing now, in words, for the chat that asks. Its
 * output lines only grow when a tool starts, so a model writing eight files
 * in one call showed four minutes of nothing, and the build's lead told its
 * owner the worker "looks stalled" while it was working (Shop Helper,
 * 2026-11-28). Undefined for a finished run or one that has not said.
 */
export function describeAgentNow(agent: FieldAgent, at: number): string | undefined {
  const n = agent.nowDoing;
  if (!n || agent.status === "succeeded" || agent.status === "failed") return undefined;
  const heard = `last heard from ${span(at - n.heardAt)} ago`;
  if (n.what === "merging") return `checking its work before merging it (tests and review), for ${span(at - n.since)}`;
  if (n.what === "tool") return `running ${n.tool ?? "a tool"} for ${span(at - n.since)}`;
  if (n.what === "writing") return `working: its model is writing a ${n.tool || "tool"} call, ${span(at - n.since)} into this reply, ${heard}`;
  return `working: waiting on its model's reply for ${span(at - n.since)} (a long reply can be several minutes of writing files)`;
}

/**
 * The model a run is on, in words, for the agent that started it: an
 * orchestrator told to put every worker on one model could ask for it at
 * spawn and then had no way to see what the run was on (ScanProgress campaign,
 * 2026-12-23). The resolved model is the fact; the pin is only what was asked,
 * and the line says so until the run has resolved, and when the two differ.
 */
export function describeAgentModel(s: Pick<FieldAgentStatus, "model" | "modelPinned">): string {
  if (s.model) return s.modelPinned && s.modelPinned !== s.model ? `${s.model} (NOT the ${s.modelPinned} it was started for)` : s.model;
  if (s.modelPinned) return `${s.modelPinned} (asked for; the run has not reached its model yet, ask again to confirm)`;
  return "not resolved yet (none was named, so it takes the owner's default)";
}

export function buildAgentStatus(agent: FieldAgent): FieldAgentStatus {
  const done = agent.status === "succeeded" || agent.status === "failed";
  // Real progress: count tool calls the run has started. The old heuristic
  // (output.length * 5) stayed pinned at 0 for canonical-loop runs because
  // their text streams elsewhere and output[] only fills at finalize. Each
  // tool_start bumps toolCalls via noteAgentActivity; cap at 90 so an
  // in-flight run never reads as complete, and a no-tool run that's still
  // working shows a small floor instead of a dead 0.
  const calls = agent.toolCalls ?? 0;
  const working = Math.min(90, calls > 0 ? calls * 8 : 5);
  return {
    id: agent.id,
    name: agent.name,
    role: agent.role,
    status: agent.status,
    currentTask: agent.currentTask,
    progress: done ? 100 : working,
    outputLines: agent.output.length,
    startedAt: agent.startedAt,
    elapsed: Date.now() - agent.startedAt,
    tokensUsed: agent.tokensUsed,
    ...(describeAgentNow(agent, Date.now()) ? { now: describeAgentNow(agent, Date.now()) } : {}),
    ...(!done && agent.nowLine ? { step: agent.nowLine } : {}),
    templateId: agent.templateId,
    ...(agent.parentSessionId ? { parentSessionId: agent.parentSessionId } : {}),
    ...(agent.parentAgentId ? { parentAgentId: agent.parentAgentId } : {}),
    ...(agent.modelPinned ? { modelPinned: agent.modelPinned } : {}),
    ...(agent.model ? { model: agent.model } : {}),
  };
}
