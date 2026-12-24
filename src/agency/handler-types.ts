import type { AgencyAgent, AgentStatus } from "./types.js";

export interface FieldAgent extends AgencyAgent {
  output: string[];
  streamCallback?: (agentId: string, chunk: string) => void;
  abortController?: AbortController;
  startedAt: number;
  tokensUsed: number;
  messageQueue: string[];
  templateId?: string;
  /** Captured at spawn time to avoid the singleton race on Handler.currentSessionId */
  parentSessionId?: string;
  /** The run that started this one (an auto-build chunk worker's orchestrator):
   *  the Agents panel nests the card under it, from the live agent-spawn frame
   *  or, after a page load, from the workers snapshot. */
  parentAgentId?: string;
  /** The parent session's agent started this run itself and said it will act
   *  on its report (agent_spawn, `when_done: wake_me`): the chat is woken when
   *  it ends, however it ended (handler-completion.ts). */
  reportsToSpawner?: boolean;
  /** Borrowed/synthetic runtime session id this run's tools record taint under
   *  (the `opts.sessionId` passed to invokeDefinition — e.g. `agent-op-<id>` for
   *  operations-executor phases). Undefined when the run uses its auto-minted
   *  `agent-<id>` session. pushCompletionToParent propagates taint FROM this
   *  bucket so it always matches where the child's tools actually recorded —
   *  see handler-events.ts `runSessionId = req.sessionId ?? agent-<agentId>`. */
  runSessionId?: string;
  /** Real progress signal: count of tool calls this run has started. The old
   *  progress heuristic keyed off output.length, which stays empty for external
   *  (canonical-loop) runs since their text streams elsewhere — so progress was
   *  pinned at 0 the entire run. noteAgentActivity increments this on each
   *  tool_start; buildStatus derives a live percentage from it. */
  toolCalls?: number;
  /** What the run is in the middle of, for whoever asks how it is doing
   *  (handler-status.ts describeAgentNow). */
  nowDoing?: AgentNow;
  /** The last "now" line announced for it (handler.ts announceNow), so a
   *  heartbeat that changes nothing sends nothing. */
  nowLine?: string;
  /** The model the run was started for, as `provider/model`: its spawner's
   *  pick, else its project's, its template's or its chat's
   *  (agents/invoke.ts resolveAgentModel). Absent: none was named, so it
   *  takes the owner's default. */
  modelPinned?: string;
  /** The provider and model its requests go to, as `provider/model`, once
   *  its driver has resolved them (server/handler-events.ts). Not always the
   *  pin: a provider with no sign-in falls through to another. */
  model?: string;
}

/** `model`: the turn is with the model. `writing`: the model is streaming a
 *  tool call's arguments (a long file). `tool`: a tool is running. `merging`:
 *  the run is over and the harness is checking its work before merging it
 *  (tests, review), which can take half an hour. */
export interface AgentNow {
  what: "model" | "writing" | "tool" | "merging";
  tool?: string;
  /** When this stretch began: the model call, or the tool. */
  since: number;
  /** When the run was last heard from. */
  heardAt: number;
}

export interface FieldAgentStatus {
  id: string;
  name: string;
  role: string;
  status: AgentStatus;
  currentTask: string | undefined;
  progress: number;
  outputLines: number;
  startedAt: number;
  elapsed: number;
  tokensUsed: number;
  /** Definition this run is bound to. Exposed so tools that need to map
   *  a runId back to the calling agent's template (e.g. agent_escalate
   *  resolving the caller's roster) can do it through the public API. */
  templateId?: string;
  /** What a running agent is doing right now, in words, with how long, for the
   *  chat that asks (describeAgentNow). */
  now?: string;
  /** Its latest step, as a live view's Activity adds it (describeAgentStep): no
   *  durations, so a view that rereads it every snapshot gets the same line. */
  step?: string;
  /** The conversation that spawned the run, when one did. */
  parentSessionId?: string;
  /** The run that started this one, when one did. */
  parentAgentId?: string;
  /** FieldAgent.modelPinned. */
  modelPinned?: string;
  /** FieldAgent.model. */
  model?: string;
}

export interface SpawnConfig {
  name: string;
  role: string;
  task: string;
  systemPrompt?: string;
  tools?: string[];
  parentSessionId?: string;
  parentAgentId?: string;
  /** InvokeOpts.reportsToSpawner, kept on the FieldAgent for its completion. */
  reportsToSpawner?: boolean;
  templateId?: string;
  /** FieldAgent.modelPinned. */
  modelPinned?: string;
  /** Borrowed runtime session id (invokeDefinition's `opts.sessionId`). When set,
   *  the run's tools record taint under this id instead of `agent-<id>`; stored on
   *  the FieldAgent so completion-time taint propagation reads the right bucket. */
  runSessionId?: string;
}

export type AgentUpdateCallback = (agentId: string, update: {
  type: "output" | "status" | "complete" | "error";
  data: string;
}) => void;
