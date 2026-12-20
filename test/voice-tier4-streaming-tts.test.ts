import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock the kokoro engine so we don't actually load 80MB of weights.
// Each `synth()` returns a controllable promise that we resolve manually
// from inside the test, which lets us reproduce the cancel-then-speak
// race that round 12's epoch counter fixes.
type Resolver = (audio: { audio: Float32Array; sampling_rate: number }) => void;

const pendingSynths: Resolver[] = [];

vi.mock("../src/voice/tier4/kokoro-engine.js", () => ({
  createKokoroEngine: vi.fn(async () => ({
    synth: vi.fn((_text: string) =>
      new Promise<{ audio: Float32Array; sampling_rate: number }>((resolve) => {
        pendingSynths.push(resolve);
      }),
    ),
    close: vi.fn(async () => {}),
    sampleRate: 24000,
    voice: "am_michael",
    modelId: "test",
    runtime: { device: "cpu", dtype: "q8", fellBack: false },
  })),
  float32ToInt16: (src: Float32Array) => {
    const out = new Int16Array(src.length);
    for (let i = 0; i < src.length; i++) out[i] = (src[i] * 0x7fff) | 0;
    return out;
  },
}));

import { createTier4StreamingTTS, snapshotTier4Diag } from "../src/voice/tier4/streaming-tts.js";

function flushTask(): Promise<void> {
  // Lets pending microtasks (then handlers attached to a resolved synth)
  // run before we make the next assertion.
  return new Promise((r) => setTimeout(r, 0));
}

describe("createTier4StreamingTTS — cancel + speak race", () => {
  beforeEach(() => {
    pendingSynths.length = 0;
  });

  afterEach(() => {
    pendingSynths.length = 0;
  });

  it("drops audio for a sentence that was cancelled mid-synth, even if speak() ran before the synth resolved", async () => {
    const onAudio = vi.fn();
    const onIdle = vi.fn();
    const tts = await createTier4StreamingTTS(
      { device: "cpu", dtype: "q8" },
      { onAudio, onIdle },
    );

    tts.speak("first");
    await flushTask();
    expect(pendingSynths.length).toBe(1);

    // User barges in. cancel() bumps the epoch and clears the queue.
    tts.cancel();
    // Mid-await, a NEW utterance arrives. The pre-fix code would reset
    // state.cancelled to false here, so when the original synth resolves
    // its audio would leak through as if it weren't cancelled.
    tts.speak("second");
    await flushTask();

    // Resolve the FIRST (cancelled) synth's audio. Without the epoch fix
    // this would call onAudio for the cancelled sentence.
    const firstResolver = pendingSynths.shift()!;
    firstResolver({ audio: new Float32Array(100).fill(0.1), sampling_rate: 24000 });
    await flushTask();

    expect(onAudio).not.toHaveBeenCalled();

    // The second sentence should now be in flight as a brand-new synth.
    expect(pendingSynths.length).toBe(1);
    const secondResolver = pendingSynths.shift()!;
    secondResolver({ audio: new Float32Array(50).fill(0.2), sampling_rate: 24000 });
    await flushTask();

    expect(onAudio).toHaveBeenCalledTimes(1);
    expect(onIdle).toHaveBeenCalledTimes(1);

    tts.close();
  });

  it("delivers audio normally when no cancel happens between speak and synth resolution", async () => {
    const onAudio = vi.fn();
    const tts = await createTier4StreamingTTS(
      { device: "cpu", dtype: "q8" },
      { onAudio },
    );

    tts.speak("hello");
    await flushTask();
    expect(pendingSynths.length).toBe(1);
    pendingSynths.shift()!({ audio: new Float32Array(40).fill(0.3), sampling_rate: 24000 });
    await flushTask();

    expect(onAudio).toHaveBeenCalledTimes(1);
    tts.close();
  });

  it("epoch bump on close() also drops in-flight audio", async () => {
    const onAudio = vi.fn();
    const tts = await createTier4StreamingTTS(
      { device: "cpu", dtype: "q8" },
      { onAudio },
    );

    tts.speak("hello");
    await flushTask();
    expect(pendingSynths.length).toBe(1);

    tts.close();
    pendingSynths.shift()!({ audio: new Float32Array(40).fill(0.4), sampling_rate: 24000 });
    await flushTask();

    expect(onAudio).not.toHaveBeenCalled();
  });

  it("diag tracks totalSentences and cancelledSentences across a barge-in cycle", async () => {
    const onAudio = vi.fn();
    const tts = await createTier4StreamingTTS(
      { device: "cpu", dtype: "q8" },
      { onAudio },
    );

    tts.speak("first");
    await flushTask();
    tts.cancel();
    tts.speak("second");
    await flushTask();

    // First synth resolves AFTER cancel — must count as cancelled, not delivered.
    pendingSynths.shift()!({ audio: new Float32Array(8).fill(0.1), sampling_rate: 24000 });
    await flushTask();

    // Second synth resolves cleanly — counts as delivered.
    pendingSynths.shift()!({ audio: new Float32Array(8).fill(0.2), sampling_rate: 24000 });
    await flushTask();

    const diag = snapshotTier4Diag(tts);
    expect(diag).not.toBeNull();
    expect(diag!.totalSentences).toBe(1);
    expect(diag!.cancelledSentences).toBe(1);
    expect(onAudio).toHaveBeenCalledTimes(1);

    tts.close();
  });
});

describe("createTier4StreamingTTS — a line in its own voice", () => {
  beforeEach(() => { pendingSynths.length = 0; });

  it("synthesizes a line given a voice in that voice, and the next in the session's", async () => {
    const { createKokoroEngine } = await import("../src/voice/tier4/kokoro-engine.js");
    const tts = await createTier4StreamingTTS({ device: "cpu", dtype: "q8", voice: "am_michael" }, {});
    const engine = await (createKokoroEngine as unknown as { mock: { results: Array<{ value: Promise<{ synth: ReturnType<typeof vi.fn> }> }> } }).mock.results.at(-1)!.value;
    tts.speak("The labels are ready.", { voice: "bf_emma" });
    tts.speak("Anything else?");
    await flushTask();
    pendingSynths.shift()!({ audio: new Float32Array(4), sampling_rate: 24000 });
    await flushTask();
    expect(engine.synth.mock.calls.map((c) => [c[0], (c[1] as { voice?: string }).voice])).toEqual([
      ["The labels are ready.", "bf_emma"],
      ["Anything else?", "am_michael"],
    ]);
  });
});
