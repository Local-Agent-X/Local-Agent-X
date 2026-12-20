// Which voice a call speaks in (agent-voice.ts): an agent's chat in that agent's
// voice on whichever engine runs, when that engine can speak it; and the voice a
// line from another agent (a room's reply) may be said in.
import { describe, expect, it } from "vitest";
import { speakableVoice, withAgentVoice } from "./agent-voice.js";
import type { ResolvedVoiceSettings } from "./settings.js";

const sidecar = { engine: "python", ttsVoice: "am_michael" } as ResolvedVoiceSettings;
const kokoro = { engine: "tier4", tier4Voice: "af_heart" } as ResolvedVoiceSettings;
const edge = { engine: "tier4", tier4Provider: "edge-tts", tier4Voice: "en-US-AriaNeural" } as ResolvedVoiceSettings;
const cpu = { engine: "cpu" } as unknown as ResolvedVoiceSettings;
const voices: Record<string, string> = { "chat-invo": "bf_emma", "chat-clone": "vx:optimus" };
const voiceOf = (chatId: string) => voices[chatId];

describe("a call's voice, by whose chat it is", () => {
  it("speaks in the agent's voice on the sidecar, a clone included", () => {
    expect(withAgentVoice(sidecar, "chat-invo", voiceOf).ttsVoice).toBe("bf_emma");
    expect(withAgentVoice(sidecar, "chat-clone", voiceOf).ttsVoice).toBe("vx:optimus");
  });

  it("speaks in the agent's Kokoro voice in-process, never a clone it cannot say", () => {
    expect(withAgentVoice(kokoro, "chat-invo", voiceOf).tier4Voice).toBe("bf_emma");
    expect(withAgentVoice(kokoro, "chat-clone", voiceOf)).toBe(kokoro);
  });

  it("keeps the user's voice on another provider, on the CPU engine, and in any other chat", () => {
    expect(withAgentVoice(edge, "chat-invo", voiceOf)).toBe(edge);
    expect(withAgentVoice(cpu, "chat-invo", voiceOf)).toBe(cpu);
    expect(withAgentVoice(sidecar, "chat-main", voiceOf)).toBe(sidecar);
  });

  it("lets a line be said in another agent's voice only where the engine can", () => {
    expect(speakableVoice("bf_emma", sidecar)).toBe("bf_emma");
    expect(speakableVoice("vx:optimus", sidecar)).toBe("vx:optimus");
    expect(speakableVoice("vx:optimus", kokoro)).toBeUndefined();
    expect(speakableVoice("bf_emma", edge)).toBeUndefined();
    expect(speakableVoice(undefined, sidecar)).toBeUndefined();
  });
});
