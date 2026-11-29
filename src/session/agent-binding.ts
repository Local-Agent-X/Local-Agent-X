/**
 * Which personal agent a chat belongs to. A personal agent (agents/personal.ts)
 * has one standing chat; this file is the one record of that link, and the
 * one answer every gate reads to learn whose chat a session is.
 *
 * Kept beside the transcript, not in it, for the reason the model pin is
 * (session/model-pin.ts): a turn rewrites the whole session log from the copy
 * it loaded, so a field written into the log mid-turn would be lost.
 *
 * A bound chat reaches only its agent's tools. This module is a leaf (the tool
 * registry reads it), so it cannot import the agent store: the agents module
 * registers what an agent holds (`setBoundAgentSource`). A bound chat whose
 * agent is gone, or with no source registered, reaches nothing: the fence
 * fails shut, never open.
 */
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { createJsonStore, type JsonStore } from "../util/json-store.js";
import { isPinnableSessionId } from "./model-pin.js";

export interface AgentBinding {
  agentId: string;
  boundAt: string;
}

interface BindingFile extends Record<string, unknown> {
  bindings: Record<string, AgentBinding>;
}

/** How long a read of the file is reused. Every tool of every chat's schema asks
 *  whether its session is bound, so the file is not re-read per tool; a write
 *  in this process is seen at once, one from another process within this. */
const REREAD_AFTER_MS = 1000;

export function createAgentBindingStore(file: string | (() => string)) {
  const store: JsonStore<BindingFile> = createJsonStore<BindingFile>(file, { defaults: () => ({ bindings: {} }) });
  let held: { at: number; bindings: Record<string, AgentBinding> } | null = null;
  const bindings = (): Record<string, AgentBinding> => {
    if (!held || Date.now() - held.at >= REREAD_AFTER_MS) held = { at: Date.now(), bindings: store.load().bindings };
    return held.bindings;
  };
  const change = (fn: (draft: Record<string, AgentBinding>) => void): void => {
    held = { at: Date.now(), bindings: store.mutate((draft) => { fn(draft.bindings); return draft.bindings; }) };
  };
  return {
    get(sessionId: string): AgentBinding | null {
      if (!isPinnableSessionId(sessionId)) return null;
      return bindings()[sessionId] ?? null;
    },
    /** The agent's standing chat, or null. */
    chatOf(agentId: string): string | null {
      const found = Object.entries(bindings()).find(([, binding]) => binding.agentId === agentId);
      return found ? found[0] : null;
    },
    set(sessionId: string, agentId: string): AgentBinding {
      if (!isPinnableSessionId(sessionId)) throw new Error("invalid session id");
      const record: AgentBinding = { agentId, boundAt: new Date().toISOString() };
      change((draft) => { draft[sessionId] = record; });
      return record;
    },
    /** Drop every chat bound to `agentId`: the chats become ordinary ones. */
    clearAgent(agentId: string): void {
      if (!Object.values(store.load().bindings).some((binding) => binding.agentId === agentId)) return;
      change((draft) => {
        for (const [sessionId, binding] of Object.entries(draft)) {
          if (binding.agentId === agentId) delete draft[sessionId];
        }
      });
    },
  };
}

export type AgentBindingStore = ReturnType<typeof createAgentBindingStore>;

let instance: AgentBindingStore | null = null;

/** The bindings under the LAX data dir. */
export function agentBindings(): AgentBindingStore {
  instance ??= createAgentBindingStore(() => join(getLaxDir(), "session-agent-bindings.json"));
  return instance;
}

/** Test-only: point the bindings at another file, or back at the data dir. */
export function _setAgentBindingsForTest(store: AgentBindingStore | null): void {
  instance = store;
}

/** What the agents module knows about a bound chat's agent. */
export interface BoundAgentSource {
  /** May this agent hold this tool? False for an agent that no longer exists. */
  allowsTool(agentId: string, toolName: string): boolean;
  /** Who the agent is, as its chat's prompt says it; undefined when it is gone. */
  identity(agentId: string): string | undefined;
}

let source: BoundAgentSource | null = null;

/** The agents module registers itself when it loads (agents/personal.ts). */
export function setBoundAgentSource(next: BoundAgentSource | null): void {
  source = next;
}

/** The personal agent whose standing chat this is, or undefined for every other session. */
export function boundAgentOf(sessionId: string | undefined): string | undefined {
  return sessionId ? agentBindings().get(sessionId)?.agentId : undefined;
}

/**
 * Why a bound chat may not hold this tool, or undefined: the session is not a
 * personal agent's chat, or its agent holds the tool. One answer for the
 * schema (tool-registry.ts hiddenForSession) and for dispatch (session/policy.ts).
 */
export function boundAgentToolRefusal(toolName: string, sessionId: string | undefined): string | undefined {
  const agentId = boundAgentOf(sessionId);
  if (agentId === undefined) return undefined;
  if (source?.allowsTool(agentId, toolName)) return undefined;
  return `"${toolName}" is not one of this agent's tools; the user chooses them in the agent's settings`;
}

/** The identity section of a bound chat's prompt; empty for every other session. */
export function boundAgentIdentity(sessionId: string | undefined): string {
  const agentId = boundAgentOf(sessionId);
  return agentId === undefined ? "" : source?.identity(agentId) ?? "";
}
