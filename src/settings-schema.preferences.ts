/**
 * Preferences the Settings page and the chat UI save through POST
 * /api/settings that the server runtime never mirrors into config.json:
 * appearance, onboarding, voice, and memory embeddings. The renderer, the
 * voice pipeline (voice/voice-session/settings.ts) and the memory index read
 * them from settings.json directly, and ignore a value they do not recognize.
 *
 * Part of FLIPPABLE_SETTINGS (settings-schema.ts); every key public/js posts is
 * declared somewhere in it (settings-schema.ui-posts.test.ts).
 */
import { z } from "zod";
import type { FlippableSetting } from "./settings-schema.js";
import { SPEED_MIN, SPEED_MAX } from "./voice/tier4/env.js";

/** A voice choice the UI clears by sending null or an empty string. */
const clearable = z.string().nullable();

// A setting that decides which outside service receives the user's memory
// text, microphone audio or replies is the user's: the agent may move it only
// toward keeping that data on this machine (settings-change-direction.ts).
const MEMORY_EMBEDDINGS = "Settings → Memory → Memory Embeddings";
const VOICE_SYSTEM = "Settings → Media → Voice System";

export const PREFERENCE_SETTINGS: ReadonlyArray<FlippableSetting> = [
  {
    field: "palette",
    owner: "agent",
    validate: z.enum(["aurora", "forge", "phosphor", "nebula", "cobalt", "bloom", "graphite"]),
    runtime: false,
    // The open window repaints from the broadcast: without it a palette the
    // agent set was saved and reported done while the window kept its old one.
    broadcast: true,
    description: "Accent palette applied across the app, in both light and dark mode",
  },
  {
    // Its own key, not an eighth palette: the one-time appearance default
    // (settings.ts) resets `palette` and must never drop the user's skin.
    field: "skin",
    owner: "agent",
    validate: z.string().regex(/^[a-z0-9-]{0,40}$/),
    runtime: false,
    broadcast: true,
    description: "The user's own theme for the app window, by its folder name in the skin library (the skin tool makes them); \"\" is the built-in look",
  },
  {
    field: "onboarded",
    owner: "agent",
    validate: z.boolean(),
    runtime: false,
    description: "Whether the first-run setup wizard has been completed",
  },
  {
    field: "agentFeedsAutoOpen",
    owner: "agent",
    validate: z.boolean(),
    runtime: false,
    description: "Whether the AGENTS panel opens by itself whenever an agent spawns. On by default",
  },
  {
    field: "embeddingProvider",
    owner: "protected", where: MEMORY_EMBEDDINGS,
    validate: z.enum(["local", "ollama", "openai", "gemini"]),
    runtime: false,
    description: "Embedding backend for memory search. local=built-in, no network; ollama=a local Ollama model; openai/gemini send memory text to that provider's API",
  },
  {
    field: "embeddingModel",
    owner: "protected", where: MEMORY_EMBEDDINGS,
    validate: z.string(),
    runtime: false,
    description: "Model name within embeddingProvider. Empty = that provider's default",
  },
  {
    field: "voiceEngine",
    owner: "agent",
    validate: z.enum(["tier4", "python", "cpu_fallback"]),
    runtime: false,
    broadcast: true,
    description: "Voice backend. tier4=in-process, python=the installed voice sidecar, cpu_fallback=slow CPU-only engine",
  },
  {
    field: "voiceModel",
    owner: "agent",
    validate: z.string(),
    runtime: false,
    description: "Model a spoken voice turn runs on. Empty = the provider's fast tier (e.g. claude-haiku-4-5); \"chat\" = the chat model itself, with light thinking; or an explicit model id",
  },
  {
    field: "voiceMode",
    owner: "protected", where: VOICE_SYSTEM,
    validate: z.enum(["browser", "standard"]),
    runtime: false,
    broadcast: true,
    description: "Voice chat tier. browser=the browser's own speech recognition and voices; standard=the server voice pipeline",
  },
  {
    field: "voiceTier4Provider",
    owner: "protected", where: VOICE_SYSTEM,
    validate: z.string(),
    runtime: false,
    broadcast: true,
    description: "Text-to-speech provider for spoken replies (browser, edge-tts, kokoro). Empty = the engine's default. edge-tts sends reply text to Microsoft",
  },
  {
    field: "voiceSttProvider",
    owner: "protected", where: VOICE_SYSTEM,
    validate: z.string(),
    runtime: false,
    broadcast: true,
    description: "Speech-to-text provider (browser, local-whisper, groq, openai, mistral). Empty = the engine's default. groq/openai/mistral send microphone audio to that provider",
  },
  {
    field: "voiceSidecarAutoStart",
    owner: "agent",
    // The ids of voice-setup/tiers.ts's sidecar tiers (voice-setup/auto-start.ts).
    validate: z.array(z.enum(["lite", "studio", "studio-vox"])),
    runtime: false,
    broadcast: true,
    description: "Voice sidecars started when Local Agent X starts (lite, studio, studio-vox). Empty = none; each is started by hand",
  },
  {
    field: "voiceKeepReady",
    owner: "agent",
    validate: z.boolean().nullable(),
    runtime: false,
    broadcast: true,
    description: "Keep the voice models loaded between calls so voice opens instantly. Holds GPU memory (or system memory on CPU) while on. null = auto: on when the machine has room (voice/keep-ready.ts)",
  },
  {
    field: "ttsVoice",
    owner: "agent",
    validate: z.string(),
    runtime: false,
    broadcast: true,
    description: "Voice every transport speaks with by default: a voice id, or a vx:/cb: cloned-voice reference",
  },
  {
    field: "voiceTier4Voice",
    owner: "agent",
    validate: z.string(),
    runtime: false,
    description: "Voice id for the voiceTier4Provider. Empty = that provider's default",
  },
  {
    field: "voiceRealtimeVoice",
    owner: "agent",
    validate: z.string(),
    runtime: false,
    description: "Voice for the realtime voice bridge. Empty = its default",
  },
  {
    field: "voiceTier4Speed",
    owner: "agent",
    validate: z.number().min(SPEED_MIN).max(SPEED_MAX),
    runtime: false,
    description: `Speaking rate for spoken replies (${SPEED_MIN}-${SPEED_MAX})`,
  },
  {
    field: "voiceTier4Device",
    owner: "agent",
    validate: clearable,
    runtime: false,
    description: "Device the in-process TTS runs on (cpu, wasm, webgpu, dml, cuda, auto). null = auto",
  },
  {
    field: "voiceTier4Dtype",
    owner: "agent",
    validate: clearable,
    runtime: false,
    description: "Numeric precision of the in-process TTS model (fp32, fp16, q8, q4, q4f16). null = auto",
  },
  {
    field: "voiceWhisperModel",
    owner: "agent",
    validate: clearable,
    runtime: false,
    description: "Local speech-to-text model (tiny.en, base.en, small.en, parakeet-v3). parakeet-v3 is the most accurate on CPU (~670 MB download). null = auto (tiny.en)",
  },
  {
    field: "voiceWhisperDevice",
    owner: "agent",
    validate: clearable,
    runtime: false,
    description: "Device local Whisper runs on. null = auto",
  },
  {
    field: "voice_visuals_enabled",
    owner: "agent",
    validate: z.boolean(),
    runtime: false,
    description: "Whether voice replies show the animated visualizer. On by default",
  },
];
