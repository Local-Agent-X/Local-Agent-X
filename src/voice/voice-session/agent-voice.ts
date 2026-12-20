// Which voice a call speaks in, by whose chat it is: a call in a personal agent's
// chat speaks in that agent's own voice (agents/personal-voice.ts), on the engine
// these settings run; any other chat, or a voice that engine cannot speak, keeps
// the user's. Both engine paths read their settings through this (voice-session
// index.ts for the in-process engine, gpu-session.ts for the sidecar), and a line
// another agent says on the call (a room's reply) is checked by `speakableVoice`.

import { voiceOfAgentChat } from "../../agents/personal-voice.js";
import { canSpeakVoice } from "../call-voices.js";
import type { ResolvedVoiceSettings } from "./settings.js";

/** `settings` with the chat's agent's voice in the field its engine reads. */
export function withAgentVoice(settings: ResolvedVoiceSettings, sessionId: string, voiceOf: (chatId: string) => string | undefined = voiceOfAgentChat): ResolvedVoiceSettings {
  const voice = voiceOf(sessionId);
  if (!voice || !canSpeakVoice(voice, settings)) return settings;
  return settings.engine === "python" ? { ...settings, ttsVoice: voice } : { ...settings, tier4Voice: voice };
}

/** `voice` when the engine these settings run can speak it; undefined (the call's own voice) otherwise. */
export function speakableVoice(voice: string | undefined, settings: ResolvedVoiceSettings): string | undefined {
  return voice && canSpeakVoice(voice, settings) ? voice : undefined;
}
