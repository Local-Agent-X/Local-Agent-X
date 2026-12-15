/**
 * A worker run's heartbeat, relayed to the Agents panel. The runner beats while
 * the run's model holds the turn (`phase: "model"`), while it writes a long tool
 * call (`"writing"`), and while the run has not started because the scheduler
 * is holding it for a seat it needs (`"queued"`: the GPU's one job at a time).
 *
 * A queued run used to send nothing, and the panel called a skeptic waiting
 * its turn on the GPU "stalled", with a Cancel to match (habit-tracker,
 * 2026-12-15). Its beat carries what it waits for, which the row shows; any
 * other beat means it is running, and clears that.
 *
 * Every beat, a queued one included, tells the build's silence watch the run
 * is alive (chunk-runner.ts): a run waiting its turn has not hung. Chunk 3's
 * skeptic was cancelled as hung at its 15-minute limit without having started,
 * while chunk 2's held the GPU (same build).
 */
import { Handler } from "../agency/handler.js";
import type { GlobalFrame } from "../chat-ws/frames.js";

export interface AgentHeartbeat {
  phase?: string;
  activeTool?: string;
  waitingFor?: string;
}

export function relayAgentHeartbeat(
  agentId: string,
  beat: AgentHeartbeat,
  emitActivity: (agentId: string) => void,
  broadcastAll: (frame: GlobalFrame) => void,
): void {
  emitActivity(agentId);
  if (beat.phase === "queued") {
    broadcastAll({ type: "agent-update", agentId, queuedFor: beat.waitingFor || "its turn" });
    return;
  }
  try { Handler.getInstance().noteAgentModelWork(agentId, beat.phase === "model" ? undefined : beat.activeTool ?? ""); } catch { /* status is best-effort */ }
  broadcastAll({ type: "agent-update", agentId, lastActivityMs: Date.now(), queuedFor: "", ...(beat.phase === "model" ? { awaitingModel: true } : {}) });
}
