/**
 * Whether a code session holds the worker tools from its first call. Decided
 * here because two things follow it and must agree: the session's kit
 * (tool-selection.ts) and which delegating part its prompt carries
 * (context/prompt-mode.ts). A prompt that told a lead to hand parts out while
 * its tools held no worker, or the reverse, is the mismatch this prevents.
 *
 * The model's switch decides (local-runtimes/model-profile.ts
 * modelWorkerToolsLoaded): on for every provider but the local runtime, whose
 * workers run one at a time.
 */
import { hiddenForSession } from "../../tool-registry.js";
import { classifyModel } from "../../model-tiers.js";
import type { ToolDefinition } from "../../types.js";

export interface CodeSessionModel {
  sessionId: string;
  resolvedProvider: string;
  resolvedModel: string;
}

/** The worker tools this session's kit carries for its model: all of them or none. */
export async function codeSessionWorkerTools(session: CodeSessionModel): Promise<string[]> {
  const { selectTools: selectKit, CODE_SESSION_WORKER_TOOLS } = await import("../../tools/tool-kits.js");
  const { modelWorkerToolsLoaded } = await import("../../local-runtimes/model-profile.js");
  // The local provider also serves Ollama's cloud models (ollama-cloud.ts):
  // those are hosted, and their workers run side by side like any cloud model's.
  const { isCloudModel } = await import("../../ollama-cloud.js");
  const servedBy = session.resolvedProvider === "local" && isCloudModel(session.resolvedModel) ? "ollama-cloud" : session.resolvedProvider;
  const tier = classifyModel(session.resolvedModel);
  const forModel = modelWorkerToolsLoaded(session.resolvedModel, { provider: servedBy, tier }) ? selectKit(CODE_SESSION_WORKER_TOOLS) : [];
  // A session that may not start workers (an in-editor chat) holds none of them, not the two it could still call.
  return forModel.some((name) => hiddenForSession(name, session.sessionId)) ? [] : forModel;
}

/** A code session whose request carries the tool that starts a worker, on a
 *  model whose kit loads it: the prompt then says how to hand parts out. A
 *  model that only found the tool through tool_search keeps the short part. */
export async function workersAtHand(turn: CodeSessionModel & { mode?: string; loadedTools?: readonly ToolDefinition[] }): Promise<boolean> {
  if (turn.mode !== "code" || !turn.loadedTools?.some((tool) => tool.name === "agent_spawn")) return false;
  return (await codeSessionWorkerTools(turn)).length > 0;
}
