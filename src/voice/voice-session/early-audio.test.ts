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
  /** What the engines heard, a loudness per frame. */
  heard: [] as number[],
  names: Promise.resolve([] as string[]),
  /** The names a transcriber had at each transcription. */
  namesUsed: [] as string[][],
}));

const WORDS: Record<number, string> = { 8000: "one", 9000: "two", 10000: "three" };

function fakeTranscriber(name: string) {
  fake.built.push(name);
  let names: string[] = [];
  return {
    // As the real ones: the cloud engines take names, local Whisper does not.
    ...(name === "local-whisper" ? {} : { setVocabulary: (words: string[]) => { names = words; } }),
    transcribe: async (pcm: Int16Array) => {
      fake.namesUsed.push(names);
      const words: string[] = [];
      for (const s of pcm) if (WORDS[s] && words.at(-1) !== WORDS[s]) words.push(WORDS[s]);
      return words.join(" ");
    },
    close: () => {},
    runtime: { provider: "cpu", fellBack: false },
  };
}

vi.mock("../../local-only-policy.js", async (orig) => ({ ...(await orig<object>()), isLocalOnlyMode: () => false }));
vi.mock("../stt-vocabulary.js", () => ({ sttVocabularyFor: () => fake.names }));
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
  createStreamingSTT: () => ({ feedAudio: (f: Int16Array) => { fake.fedToStt += f.length; fake.heard.push(f[0]!); }, flush: () => {}, close: () => {} }),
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

function call(settings: Partial<ResolvedVoiceSettings> = {}, fields: Partial<VoiceSessionContext> = {}) {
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
    sessionId: `early-${Math.random()}`, mode: "chat", clientStt: false,
    sendAudio: () => {}, sendEvent: (e: { type: string }) => { events.push(e); }, ...fields,
  } as unknown as VoiceSessionContext;
  const session = createVoiceSessionFactory(runTurn, () => "test-key")(ctx);
  open.push(session);
  return {
    turns,
    session,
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
  fake.heard = [];
  fake.names = Promise.resolve([]);
  fake.namesUsed = [];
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
    const c = call({}, { mode: "dictate" });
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
    await vi.waitFor(() => expect(fake.fedToStt).toBe(16_000 * 15));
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

describe("the replay of early speech", () => {
  /** One turn of the event loop. */
  const turn = () => new Promise((r) => setImmediate(r));
  /** Ready, up to the first slice of the replay. */
  async function replayBegins() {
    fake.loaded();
    while (fake.heard.length === 0) await Promise.resolve();
  }

  it("hears at most 200 ms per turn of the event loop", async () => {
    const c = call();
    c.hear(QUIET, 2000);
    await replayBegins();
    const perTurn: number[] = [];
    for (let before = 0; before < 100; before = fake.heard.length) {
      if (before) await turn();
      perTurn.push(fake.heard.length - before);
    }
    expect(Math.max(...perTurn)).toBe(10); // 20 ms frames
  });

  it("live frames that arrive meanwhile queue behind it: all heard, in order", async () => {
    const c = call();
    const said = Array.from({ length: 200 }, (_, i) => i + 1); // quiet, each its own level
    const say = (levels: number[]) => levels.forEach((v) => c.session.onMicFrame(new Int16Array(320).fill(v)));
    say(said.slice(0, 100));
    await replayBegins();
    for (let i = 100; i < 200; i += 5) { say(said.slice(i, i + 5)); await turn(); }
    await vi.waitFor(() => expect(fake.heard).toHaveLength(200));
    expect(fake.heard).toEqual(said);
    say([500]);
    expect(fake.heard.at(-1)).toBe(500); // caught up: heard at once
  });

  it("a sentence begun in the backlog and finished by frames queued behind it is one sentence", async () => {
    const c = call();
    c.hear(ONE, 1000);
    await replayBegins();
    c.hear(TWO, 400); c.hear(QUIET, 1000);
    await vi.waitFor(() => expect(c.finals()).toEqual(["one two"]));
  });

  it("the process stalling in the middle of it is not a pause in the speech", async () => {
    const c = call();
    c.hear(ONE, 800); c.hear(QUIET, 400); c.hear(TWO, 800); c.hear(QUIET, 1000);
    await replayBegins();
    // Into the endpoint hold (300 ms into the quiet), then stall for longer than it.
    while (fake.heard.length < 55) await turn();
    expect(fake.heard.length).toBeLessThan(75);
    const until = Date.now() + 600;
    while (Date.now() < until) { /* a decode blocking the process */ }
    await vi.waitFor(() => expect(c.finals()).toEqual(["one two"]));
  });

  it("closing the session stops it: nothing more is heard, transcribed or answered", async () => {
    const c = call();
    c.hear(ONE, 800); c.hear(QUIET, 1000);
    await replayBegins();
    c.session.close();
    const heard = fake.heard.length;
    c.hear(TWO, 800);
    for (let i = 0; i < 20; i++) await turn();
    expect(fake.heard).toHaveLength(heard);
    expect(c.finals()).toEqual([]);
    expect(c.turns).toEqual([]);
  });

  it("muting during it (no more frames) still answers what was said", async () => {
    const c = call();
    c.hear(ONE, 800); c.hear(QUIET, 400); // speech ended, the endpoint hold still open
    await replayBegins();
    c.session.onEndOfSpeech!();
    await vi.waitFor(() => expect(c.finals()).toEqual(["one"]), 3000);
  });
});

describe("the names the user is likely to say", () => {
  const CLOUD = Object.keys(PROVIDERS).filter((p) => p !== "local-whisper");
  const speak = (c: ReturnType<typeof call>) => { c.hear(ONE, 800); c.hear(QUIET, 1000); };

  it.each(CLOUD)("reach %s before the early speech does", async (sttProvider) => {
    fake.names = new Promise((r) => setTimeout(() => r(["Claude Code"]), 100));
    const c = call({ sttProvider }, { vocabulary: "handler" });
    speak(c);
    await c.ready();
    await vi.waitFor(() => expect(c.finals()).toEqual(["one"]));
    expect(fake.namesUsed).toEqual([["Claude Code"]]);
  });

  it("are waited for one second, then the early speech is heard without them", async () => {
    let arrive: (names: string[]) => void = () => {};
    fake.names = new Promise((r) => { arrive = r; });
    const c = call({ sttProvider: "groq" }, { vocabulary: "handler" });
    speak(c);
    await c.ready();
    const readyAt = Date.now();
    await vi.waitFor(() => expect(c.finals()).toEqual(["one"]), 5000);
    expect(Date.now() - readyAt).toBeGreaterThan(900);
    // Late names still serve what is said next.
    arrive(["Claude Code"]);
    await new Promise((r) => setTimeout(r, 0));
    expect(fake.heard).toHaveLength(90);
    c.hear(TWO, 800); c.hear(QUIET, 1000);
    await vi.waitFor(() => expect(fake.namesUsed).toEqual([[], ["Claude Code"]]));
  });

  it("hold nothing up for local Whisper, which takes none", async () => {
    fake.names = new Promise(() => {});
    const c = call({}, { vocabulary: "handler" });
    speak(c);
    await c.ready();
    await vi.waitFor(() => expect(c.finals()).toEqual(["one"]), 800);
  });
});
