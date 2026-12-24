// How a tier4 voice session picks and starts its TTS engine: the provider
// order, Kokoro taking over from an engine that failed (and saying so), and
// the errors that end voice setup instead.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { VoiceSessionContext } from "../audio-ws.js";
import type { ResolvedVoiceSettings } from "./settings.js";

const state = vi.hoisted(() => ({
  created: [] as Record<string, unknown>[],
  failing: [] as string[],
  modelCached: true,
  localOnly: false,
}));

vi.mock("../stt-model-fetch.js", async (orig) => ({
  ...(await orig<typeof import("../stt-model-fetch.js")>()),
  ensureModelDownloaded: vi.fn(async () => ({})),
}));
vi.mock("../vad-model-fetch.js", async (orig) => ({
  ...(await orig<typeof import("../vad-model-fetch.js")>()),
  ensureVadModelDownloaded: vi.fn(async () => ({})),
}));
vi.mock("../whisper-model-fetch.js", async (orig) => ({
  ...(await orig<typeof import("../whisper-model-fetch.js")>()),
  ensureWhisperModelDownloaded: vi.fn(async () => ({})),
  whisperDownloadState: () => ({ cached: true, downloading: false, overallPct: 100 }),
}));
vi.mock("../whisper-stream.js", () => ({ createWhisperTranscriber: () => ({ close: () => {} }) }));
vi.mock("../stt-stream.js", () => ({ createStreamingSTT: () => ({ close: () => {} }) }));
vi.mock("../vad-stream.js", () => ({ createStreamingVAD: () => ({ close: () => {} }) }));
vi.mock("../../local-only-policy.js", async (orig) => ({
  ...(await orig<typeof import("../../local-only-policy.js")>()),
  isLocalOnlyMode: () => state.localOnly,
}));
vi.mock("../tier4/index.js", () => ({
  tier4VariantFromEnv: () => "from-env-default",
  tier4ModelDownloaded: async () => ({ cached: state.modelCached }),
  createTier4: async (opts: Record<string, unknown>) => {
    state.created.push(opts);
    if (state.failing.includes(opts.variant as string)) throw new Error(`${opts.variant} is down`);
    return { sampleRate: 24000, runtime: { variant: opts.variant }, voice: opts.voice };
  },
}));

const { initializeVoiceStack } = await import("./model-init.js");

async function start(settings: Partial<ResolvedVoiceSettings>) {
  const events: Record<string, unknown>[] = [];
  const quiet = () => {};
  const stack = await initializeVoiceStack({
    ctx: {
      sessionId: "t", mode: "chat", sendAudio: quiet,
      sendEvent: (e: Record<string, unknown>) => { events.push(e); },
    } as unknown as VoiceSessionContext,
    voiceSettings: { engine: "tier4", sttProvider: "local-whisper", ...settings },
    engine: "tier4",
    getSecret: () => "",
    ttsCallbacks: { onAudio: quiet, onIdle: quiet, onError: quiet },
    sttCallbacks: { onPartial: quiet, onError: quiet },
    vadCallbacks: { onSpeechStart: quiet, onSpeechEnd: quiet, onError: quiet },
    isClosed: () => false,
  });
  return { stack, events };
}

beforeEach(() => {
  state.created = [];
  state.failing = [];
  state.modelCached = true;
  state.localOnly = false;
  vi.stubEnv("LAX_VOICE_TIER4_PROVIDER", "");
  vi.stubEnv("LAX_VOICE_CLONE_REF", undefined);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("the engine a tier4 session speaks with", () => {
  it("is the saved provider, then the environment's, then the default", async () => {
    await start({});
    vi.stubEnv("LAX_VOICE_TIER4_PROVIDER", " kitten ");
    await start({});
    await start({ tier4Provider: "edge-tts" });
    expect(state.created.map((o) => o.variant)).toEqual(["from-env-default", "kitten", "edge-tts"]);
  });

  it("is given only the options that are set", async () => {
    const { stack } = await start({ tier4Provider: "kokoro", tier4Voice: "am_michael", tier4Speed: 1.1 });
    expect(Object.keys(state.created[0]).sort()).toEqual(["referenceWavPath", "speed", "variant", "voice"]);
    expect(stack?.ttsSampleRate).toBe(24000);
    expect(stack?.ttsRuntime).toEqual({ variant: "kokoro", voice: "am_michael", speed: 1.1 });
  });

  it("is Kokoro, announced, without the failed engine's voice, when that engine fails", async () => {
    state.failing = ["edge-tts"];
    const { stack, events } = await start({ tier4Provider: "edge-tts", tier4Voice: "en-US-GuyNeural" });
    expect(state.created.map((o) => [o.variant, o.voice])).toEqual([["edge-tts", "en-US-GuyNeural"], ["kokoro", undefined]]);
    expect(events.at(-1)).toEqual({ type: "tts_fallback", from: "edge-tts", to: "kokoro", reason: "edge-tts is down" });
    expect(stack?.tts).toBeTruthy();
  });

  it("ends setup with voice_error when Kokoro itself fails", async () => {
    state.failing = ["kokoro"];
    const { stack, events } = await start({ tier4Provider: "kokoro" });
    expect(stack).toBeNull();
    expect(state.created).toHaveLength(1);
    expect(events.at(-1)).toEqual({ type: "voice_error", message: "kokoro is down" });
  });

  it("is Kokoro in local-only mode, and only when its model is on disk", async () => {
    state.localOnly = true;
    await start({ tier4Provider: "edge-tts" });
    expect(state.created.map((o) => o.variant)).toEqual(["kokoro"]);

    state.modelCached = false;
    const { stack, events } = await start({ tier4Provider: "edge-tts" });
    expect(stack).toBeNull();
    expect(state.created).toHaveLength(1);
    expect(events.at(-1)?.type).toBe("voice_error");
  });
});
