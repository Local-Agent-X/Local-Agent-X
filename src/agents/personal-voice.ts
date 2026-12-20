/**
 * A personal agent's own speaking voice: the voice a call in its chat speaks
 * in, and the voice its replies in a room are said in on a call there. Chosen
 * by the user in its settings (agents/personal.ts `updatePersonalAgent`), kept
 * in its `personal` block, and one of the voices a call engine here can speak
 * (voice/call-voices.ts): a Kokoro voice or one of the user's clones. Absent,
 * the agent speaks in the user's own voice setting, as the main chat does.
 */
import { AgentTemplateStore } from "../agent-store/index.js";
import { agentBindings } from "../session/agent-binding.js";
import { isCallVoiceId } from "../voice/call-voices.js";
import type { PersonalAgentTemplate } from "./personal.js";

/** The voice a patch sets: "" or null clears it; anything else must be a voice a call can speak. */
export function parseAgentVoice(value: unknown): string | { error: string } {
  if (value === null || value === "") return "";
  if (typeof value !== "string" || !isCallVoiceId(value.trim())) return { error: "That is not a voice a call here can speak" };
  return value.trim();
}

/** The agent's own voice, or undefined when it speaks in the user's. */
export function voiceOfAgent(agentId: string, store = AgentTemplateStore.getInstance()): string | undefined {
  const template = store.get(agentId) as PersonalAgentTemplate | null | undefined;
  return template?.personal?.voice || undefined;
}

/** The voice of the agent whose chat (or run) this is; undefined for any other chat. */
export function voiceOfAgentChat(chatId: string, store = AgentTemplateStore.getInstance()): string | undefined {
  const binding = agentBindings().get(chatId);
  return binding?.agentId ? voiceOfAgent(binding.agentId, store) : undefined;
}
