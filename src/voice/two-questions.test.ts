// Two approvals asked one after the other on a call, and an answer to the first
// that is still going when the second comes up. Every engine of the call says
// when the user's words began, and those begun before a question was over
// answer nothing: "Yes. … Go ahead." approved the email and then a payment.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GPUBridgeCallbacks } from "./gpu-bridge.js";
import type { VoiceSession, VoiceSessionContext } from "./audio-ws.js";
import type { VoiceTurnRunner } from "./voice-session/index.js";
import { READ_MS } from "./voice-session/spoken-question.js";
import { ASK_AGAIN, createSpokenApprovals } from "../server/voice-spoken-approval.js";

const engine = vi.hoisted(() => ({
  gpu: undefined as GPUBridgeCallbacks | undefined,
  gpuSaid: [] as number[],
  tts: undefined as { onAudio(pcm: Int16Array): void; onIdle(): void } | undefined,
  vad: undefined as { onSpeechStart(): void; onSpeechEnd(): void } | undefined,
  words: "",
  settings: {} as Record<string, unknown>,
}));
vi.mock("./gpu-bridge.js", () => ({
  createGPUBridge: (cb: GPUBridgeCallbacks) => {
    engine.gpu = cb;
    return { ready: () => new Promise(() => {}), feedAudio: () => {}, flush: () => {}, speak: (_t: string, id: number) => { engine.gpuSaid.push(id); }, cancelTTS: () => {}, reset: () => {}, setSttContext: () => {}, close: () => {}, ttsSampleRate: 24000, micSampleRate: 16000 };
  },
}));
vi.mock("./voice-session/settings.js", () => ({ resolveVoiceSettings: () => engine.settings }));
vi.mock("./voice-session/model-init.js", () => ({
  initializeVoiceStack: async (o: { ttsCallbacks: typeof engine.tts; vadCallbacks: typeof engine.vad }) => {
    engine.tts = o.ttsCallbacks;
    engine.vad = o.vadCallbacks;
    return {
      stt: { feedAudio: () => {}, flush: () => {}, close: () => {} }, vad: { feedAudio: () => {}, close: () => {} }, ttsSampleRate: 24000,
      tts: engine.settings.tier4Provider === "browser" ? null : { speak: () => {}, cancel: () => {}, close: () => {} },
      whisper: { transcribe: async () => engine.words, close: () => {} },
    };
  },
}));
vi.mock("../local-only-policy.js", async (orig) => ({ ...(await orig<object>()), isLocalOnlyMode: () => false }));

const { createGpuSession } = await import("./gpu-session.js");
const { createVoiceSessionFactory } = await import("./voice-session/index.js");

interface Call { session: VoiceSession; play(ms: number): void; say(words: string): Promise<void>; begin(): void; end(words: string): Promise<void> }
const tick = () => vi.advanceTimersByTimeAsync(0);
const audio = (ms: number) => new Int16Array(24 * ms);
const ctxOf = (clientStt: boolean, device = "phone") => ({ sessionId: `two-${Math.random()}`, mode: "chat", device, clientStt, sendAudio: () => {}, sendEvent: () => {} }) as unknown as VoiceSessionContext;
const LOUD = new Int16Array(16000).fill(9000);
const call = (session: VoiceSession, play: Call["play"], begin: Call["begin"], end: Call["end"]): Call => ({ session, play, begin, end, say: async (words) => { begin(); await end(words); } });

const gpuPlays = (ms: number) => { engine.gpu!.onAudioChunk?.(audio(ms), 24000, engine.gpuSaid.at(-1)!, true); for (const id of engine.gpuSaid.splice(0)) engine.gpu!.onAudioDone?.(id, 0, false); };
const byClient = (session: VoiceSession, play: Call["play"]) => call(session, play, () => session.onTranscript!("y", false), async (words) => { session.onTranscript!(words, true); await tick(); });

const CALLS: Record<string, (run: VoiceTurnRunner) => Promise<Call>> = {
  "the voice system's ears and voice": async (run) => {
    const session = createGpuSession(ctxOf(false), run);
    engine.gpu!.onReady?.("gpu");
    return call(session, gpuPlays, () => { engine.gpu!.onSpeechStart?.(); }, async (words) => { engine.gpu!.onSpeechEnd?.(); engine.gpu!.onFinal?.(words, 1); await tick(); });
  },
  "the phone's own ears": async (run) => {
    const session = createGpuSession(ctxOf(true), run);
    engine.gpu!.onReady?.("gpu");
    return byClient(session, gpuPlays);
  },
  "in-process": async (run) => {
    engine.settings = { engine: "tier4", sttProvider: "local-whisper" };
    const session = createVoiceSessionFactory(run, () => "")(ctxOf(false));
    await tick();
    return call(session, (ms) => { engine.tts!.onAudio(audio(ms)); engine.tts!.onIdle(); }, () => { engine.vad!.onSpeechStart(); session.onMicFrame(LOUD); }, async (words) => { engine.words = words; engine.vad!.onSpeechEnd(); await vi.advanceTimersByTimeAsync(2000); });
  },
  "the browser's ears and voice": async (run) => {
    engine.settings = { engine: "tier4", sttProvider: "browser", tier4Provider: "browser" };
    const session = createVoiceSessionFactory(run, () => "")(ctxOf(true, "desktop"));
    await tick();
    return byClient(session, (ms) => { session.onClientSpeech!(true); setTimeout(() => session.onClientSpeech!(false), ms); });
  },
};

// Set to the Browser voice, a phone has nothing that says the reply or reports it.
it.each([
  ["words begun as it is shown are not", "phone", 50, ""],
  ["words begun once it can have been read are", "phone", 1_000, "yes"],
  ["nor are they on a page that has no voice of its own", "desktop", 50, ""],
  ["and there too once it can have been read", "desktop", 1_000, "yes"],
])("a question that is only shown: %s an answer to it", async (_what, device, after, answer) => {
  vi.useFakeTimers();
  engine.settings = { engine: "tier4", sttProvider: "browser", tier4Provider: "browser" };
  const heard: Array<string | null> = [];
  open = createVoiceSessionFactory(async ({ onDelta, awaitAnswer, history }) => {
    onDelta("Should I?");
    heard.push(await awaitAnswer!(60_000, new AbortController().signal));
    return { assistantText: "", updatedHistory: history };
  }, () => "")(ctxOf(true, device));
  await tick();
  const c = byClient(open, () => {});
  await c.say("email bob");
  // What a page without speechSynthesis reports (public/js/chat-voice-tts.js).
  if (device === "desktop") open.onClientSpeech!(false);
  await vi.advanceTimersByTimeAsync(after);
  await c.say("yes");
  expect(heard).toEqual([answer]);
});

it("the orb and a call give the same time to read one", () => {
  const orb = readFileSync(join(import.meta.dirname, "../../public/js/drive-orb.js"), "utf8");
  expect(Number(/const READ_MS = (\d+);/.exec(orb)![1])).toBe(READ_MS);
});

let open: VoiceSession | undefined;
afterEach(() => { open?.close(); engine.gpuSaid.length = 0; vi.useRealTimers(); });

it.each(["the phone's own ears", "the browser's ears and voice"])("on a call with %s, words nobody saw begin are asked about again", async (name) => {
  vi.useFakeTimers();
  const heard: Array<string | null> = [];
  const c = await CALLS[name](async ({ onDelta, awaitAnswer, history }) => {
    onDelta("Should I?");
    heard.push(await awaitAnswer!(60_000, new AbortController().signal));
    return { assistantText: "", updatedHistory: history };
  });
  open = c.session;
  await c.say("email bob");
  c.play(10);
  await vi.advanceTimersByTimeAsync(5000);
  c.session.onTranscript!("yes", true);
  await tick();
  expect(heard).toEqual([""]);
});

describe.each(Object.entries(CALLS))("on a call with %s", (_name, start) => {
  it("words said while the question is still on its way out are no answer", async () => {
    vi.useFakeTimers();
    const heard: Array<string | null> = [];
    const c = await start(async ({ onDelta, awaitAnswer, history }) => {
      onDelta("Should I go ahead?");
      heard.push(await awaitAnswer!(60_000, new AbortController().signal));
      return { assistantText: "", updatedHistory: history };
    });
    open = c.session;
    await c.say("email bob");
    await vi.advanceTimersByTimeAsync(10);
    await c.say("Go ahead.");
    expect(heard).toEqual([""]);
  });

  it("an answer begun before the second question was over approves only the first", async () => {
    vi.useFakeTimers();
    const said: string[] = [];
    const answered: Array<[string, boolean]> = [];
    let approvals!: ReturnType<typeof createSpokenApprovals>;
    const c = await start(async ({ onDelta, awaitAnswer, signal, history }) => {
      approvals = createSpokenApprovals({ speak: (line) => { said.push(line); onDelta(line); }, awaitAnswer, turnSignal: signal, log: () => {}, resolve: (id, yes) => { answered.push([id, yes]); return true; }, leave: () => {} });
      return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ assistantText: "", updatedHistory: history })));
    });
    open = c.session;
    await c.say("email bob and pay eve");
    approvals.requested({ approvalId: "email", context: "Email bob", toolName: "email_send" });
    approvals.requested({ approvalId: "pay", context: "Pay 900 to Eve", toolName: "pay" });
    await tick();
    expect(said).toHaveLength(1);
    c.play(2000);
    await vi.advanceTimersByTimeAsync(2100);
    await c.say("Yes.");
    expect(answered).toEqual([["email", true]]);

    expect(said.at(-1)).toContain("Pay 900 to Eve");
    c.begin();
    c.play(3000);
    await vi.advanceTimersByTimeAsync(3500);
    await c.end("Go ahead.");
    expect(answered).toHaveLength(1);
    expect(said.at(-1)).toBe(ASK_AGAIN);

    c.play(1000);
    await vi.advanceTimersByTimeAsync(6000);
    await c.say("Go ahead.");
    expect(answered).toEqual([["email", true], ["pay", true]]);
  });
});
