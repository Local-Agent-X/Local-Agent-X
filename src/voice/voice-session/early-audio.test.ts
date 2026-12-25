// What the user says while the in-process speech models load. The session dropped all of
// it: with no engine yet, onMicFrame returned before it reached the queue meant for it.
// Runs the real model-init and turn machine; only the engines themselves are fakes, which
// work on the audio: the VAD hears loud samples, and the transcriber returns the word for
// each loudness, so a test sees exactly what was in each utterance.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceSessionContext } from "../audio-ws.js";
import type { SttProviderName } from "../stt-providers/types.js";
import type { ResolvedVoiceSettings, VoiceEngineId } from "./settings.js";
import type { VoiceTurnRunner } from "./types.js";

const fake = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  loaded: () => {},
  loading: Promise.resolve(),
  fedToStt: 0,
  built: [] as string[],
  /** Transcription time by utterance, first to last (default: none). */
  delaysMs: [] as number[],
}));

const WORDS: Record<number, string> = { 8000: "one", 9000: "two", 10000: "three" };

function fakeTranscriber(name: string) {
  fake.built.push(name);
  return {
    transcribe: async (pcm: Int16Array) => {
      const words: string[] = [];
      for (const s of pcm) if (WORDS[s] && words.at(-1) !== WORDS[s]) words.push(WORDS[s]);
      const delay = fake.delaysMs.shift();
      if (delay) await new Promise((r) => setTimeout(r, delay));
      return words.join(" ");
    },
    close: () => {},
    runtime: { provider: "cpu", fellBack: false },
  };
}

vi.mock("../../local-only-policy.js", async (orig) => ({ ...(await orig<object>()), isLocalOnlyMode: () => false }));
vi.mock("./settings.js", () => ({ resolveVoiceSettings: () => fake.settings }));
vi.mock("../stt-model-fetch.js", () => ({ ensureModelDownloaded: () => fake.loading, getModelPaths: () => ({}) }));
vi.mock("../tts-model-fetch.js", () => ({ ensureTTSModelDownloaded: async () => {}, getTTSModelPaths: () => ({}) }));
vi.mock("../vad-model-fetch.js", () => ({ ensureVadModelDownloaded: async () => {}, getVadModelPaths: () => ({}) }));
vi.mock("../whisper-model-fetch.js", () => ({
  ensureWhisperModelDownloaded: async () => ({}),
  getWhisperModelPaths: () => ({ variant: "tiny.en" }),
  whisperDownloadState: () => ({ cached: true }),
}));
const fakeTts = { speak: () => {}, cancel: () => {}, close: () => {}, sampleRate: 24000 };
vi.mock("../tts-stream.js", () => ({ createStreamingTTS: () => fakeTts }));
vi.mock("../tier4/index.js", () => ({
  createTier4: async () => fakeTts, tier4ModelDownloaded: async () => ({ cached: true }), tier4VariantFromEnv: () => "kokoro",
}));
vi.mock("../stt-stream.js", () => ({
  createStreamingSTT: () => ({ feedAudio: (f: Int16Array) => { fake.fedToStt += f.length; }, flush: () => {}, close: () => {} }),
}));
vi.mock("../whisper-stream.js", () => ({ createWhisperTranscriber: () => fakeTranscriber("local-whisper") }));
vi.mock("../stt-providers/groq.js", () => ({ createGroqTranscriber: () => fakeTranscriber("groq") }));
vi.mock("../stt-providers/openai.js", () => ({ createOpenAITranscriber: () => fakeTranscriber("openai") }));
vi.mock("../stt-providers/mistral.js", () => ({ createMistralTranscriber: () => fakeTranscriber("mistral") }));
// Silero's timing as configured in vad-stream.ts: 300 ms of speech starts, 300 ms of
// silence ends.
vi.mock("../vad-stream.js", () => ({
  createStreamingVAD: (_paths: unknown, cb: { onSpeechStart: () => void; onSpeechEnd: () => void }) => {
    let speaking = false;
    let run = 0;
    return {
      feedAudio: (f: Int16Array) => {
        run = f[0]! >= 1000 === speaking ? 0 : run + f.length;
        if (run < 4800) return;
        run = 0;
        speaking = !speaking;
        if (speaking) cb.onSpeechStart(); else cb.onSpeechEnd();
      },
      isSpeaking: () => speaking, reset: () => {}, close: () => {},
    };
  },
}));

const { createVoiceSessionFactory } = await import("./index.js");

const ONE = 8000, TWO = 9000, THREE = 10000, QUIET = 20;

function call(settings: Partial<ResolvedVoiceSettings> = {}, mode: "chat" | "dictate" = "chat") {
  fake.settings = { engine: "tier4", sttProvider: "local-whisper", ...settings };
  const events: Array<{ type: string; text?: string }> = [];
  const turns: string[] = [];
  const runTurn: VoiceTurnRunner = ({ text, history, signal }) => {
    turns.push(text);
    return new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve({ assistantText: "", updatedHistory: history }));
    });
  };
  const ctx = {
    sessionId: `early-${Math.random()}`, mode, clientStt: false,
    sendAudio: () => {}, sendEvent: (e: { type: string }) => { events.push(e); },
  } as unknown as VoiceSessionContext;
  const session = createVoiceSessionFactory(runTurn, () => "test-key")(ctx);
  open.push(session);
  return {
    turns,
    hear(level: number, ms: number) {
      for (let t = 0; t < ms; t += 20) session.onMicFrame(new Int16Array(320).fill(level));
    },
    async ready() {
      fake.loaded();
      await vi.waitFor(() => expect(events.some((e) => e.type === "voice_ready")).toBe(true));
    },
    finals: () => events.filter((e) => e.type === "final").map((e) => e.text),
  };
}

const open: Array<{ close(): void }> = [];
beforeEach(() => {
  fake.loading = new Promise<void>((r) => { fake.loaded = r; });
  fake.fedToStt = 0;
  fake.built = [];
  fake.delaysMs = [];
});
afterEach(() => { for (const s of open.splice(0)) s.close(); });

// Every engine an in-process session can run with. Typed as complete records, so a new
// engine or provider does not compile until it is listed.
const ENGINES: Record<Exclude<VoiceEngineId, "python">, true> = { tier4: true, cpu_fallback: true };
const PROVIDERS: Record<SttProviderName, true> = { "local-whisper": true, groq: true, openai: true, mistral: true };
const COMBINATIONS = Object.keys(ENGINES).flatMap((engine) => Object.keys(PROVIDERS).map((provider) => [engine, provider]));

describe("speech before the in-process models are ready", () => {
  it.each(COMBINATIONS)("is transcribed at ready: engine %s, transcriber %s", async (engine, sttProvider) => {
    const c = call({ engine: engine as VoiceEngineId, sttProvider });
    c.hear(ONE, 800);
    c.hear(QUIET, 1000);
    await c.ready();
    await vi.waitFor(() => expect(c.finals()).toEqual(["one"]));
    expect(c.turns).toEqual(["one"]);
    expect(fake.built).toEqual([sttProvider]);
  });

  it("is transcribed in dictation too", async () => {
    const c = call({}, "dictate");
    c.hear(ONE, 800); c.hear(QUIET, 1000); c.hear(TWO, 800); c.hear(QUIET, 1000);
    await c.ready();
    await vi.waitFor(() => expect(c.finals()).toEqual(["one", "two"]));
  });

  it("two sentences arrive as two, in order, and the turn answers both", async () => {
    const c = call();
    c.hear(ONE, 800); c.hear(QUIET, 1500); c.hear(TWO, 800); c.hear(QUIET, 1000);
    await c.ready();
    await vi.waitFor(() => expect(c.finals()).toEqual(["one", "two"]));
    expect(c.turns.at(-1)).toBe("one two");
  });

  it("arrive in the order said when the transcriber answers the second first", async () => {
    const c = call({ sttProvider: "groq" });
    fake.delaysMs = [60, 0];
    c.hear(ONE, 800); c.hear(QUIET, 1500); c.hear(TWO, 800); c.hear(QUIET, 1000);
    await c.ready();
    await vi.waitFor(() => expect(c.finals()).toEqual(["one", "two"]));
  });

  it("a pause shorter than the endpoint hold does not split the sentence", async () => {
    const c = call();
    c.hear(ONE, 800); c.hear(QUIET, 400); c.hear(TWO, 800); c.hear(QUIET, 1000);
    await c.ready();
    await vi.waitFor(() => expect(c.finals()).toEqual(["one two"]));
  });

  it("a long quiet after the words does not get them dropped as a far-off voice", async () => {
    const c = call();
    c.hear(ONE, 600);
    c.hear(QUIET, 8000);
    await c.ready();
    await vi.waitFor(() => expect(c.finals()).toEqual(["one"]));
  });

  it("only the newest 15 s are heard", async () => {
    const c = call();
    c.hear(ONE, 1000); c.hear(QUIET, 17_000); c.hear(TWO, 1000); c.hear(QUIET, 1000);
    await c.ready();
    await vi.waitFor(() => expect(c.finals()).toEqual(["two"]));
    expect(fake.fedToStt).toBe(16_000 * 15);
  });

  it("a sentence under way at ready is finished by the live audio", async () => {
    const c = call();
    c.hear(ONE, 800);
    await c.ready();
    c.hear(TWO, 400); c.hear(QUIET, 1000);
    await vi.waitFor(() => expect(c.finals()).toEqual(["one two"]));
  });

  // Loading blocks the process, so what is said meanwhile waits in the socket and arrives
  // in a burst after ready.
  it("sentences that arrive in a burst just after ready are heard the same way", async () => {
    const c = call();
    await c.ready();
    c.hear(ONE, 800); c.hear(QUIET, 1500); c.hear(TWO, 800); c.hear(QUIET, 1500); c.hear(THREE, 800); c.hear(QUIET, 1000);
    await vi.waitFor(() => expect(c.finals()).toEqual(["one", "two", "three"]));
    expect(c.turns.at(-1)).toBe("one two three");
  });
});
