// The names the user is likely to say reach the sidecar before the speech said while it
// loaded, so that speech is transcribed with them; the wait for them is bounded.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GPUBridgeCallbacks } from "./gpu-bridge.js";
import type { VoiceSessionContext } from "./audio-ws.js";

const sidecar = vi.hoisted(() => ({
  got: [] as Array<number | string>, becomeReady: () => {}, giveNames: (_names: string[]) => {},
}));
vi.mock("./gpu-bridge.js", () => ({
  createGPUBridge: (cb: GPUBridgeCallbacks) => {
    const ready = new Promise<void>((r) => { sidecar.becomeReady = () => { cb.onReady?.("test-gpu"); r(); }; });
    return {
      ready: () => ready,
      feedAudio: (f: Int16Array) => { sidecar.got.push(f[0]!); },
      setSttVocabulary: (words: readonly string[]) => { sidecar.got.push(words.join()); },
      cancelTTS: () => {}, close: () => {}, ttsSampleRate: 24000,
    };
  },
}));
vi.mock("./voice-session/settings.js", () => ({ resolveVoiceSettings: () => ({}) }));
vi.mock("./stt-vocabulary.js", () => ({
  sttVocabularyFor: () => new Promise<string[]>((r) => { sidecar.giveNames = r; }),
}));

const { createGpuSession } = await import("./gpu-session.js");

function open() {
  const ctx = {
    sessionId: `names-${Math.random()}`, mode: "dictate", vocabulary: "handler", sendAudio: () => {}, sendEvent: () => {},
  } as unknown as VoiceSessionContext;
  const s = createGpuSession(ctx, async ({ history }) => ({ assistantText: "", updatedHistory: history }));
  return { s, say: (v: number) => s.onMicFrame(new Int16Array(320).fill(v)) };
}

beforeEach(() => { sidecar.got = []; vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("sends the names, then the early audio, then what was said during the wait", async () => {
  const { s, say } = open();
  say(1);
  sidecar.becomeReady();
  say(2);
  await vi.advanceTimersByTimeAsync(500);
  expect(sidecar.got).toEqual([]);
  sidecar.giveNames(["Claude Code"]);
  await vi.advanceTimersByTimeAsync(0);
  say(3);
  expect(sidecar.got).toEqual(["Claude Code", 1, 2, 3]);
  s.close();
});

it("stops waiting after one second", async () => {
  const { s, say } = open();
  say(1);
  sidecar.becomeReady();
  await vi.advanceTimersByTimeAsync(999);
  expect(sidecar.got).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(sidecar.got).toEqual([1]);
  sidecar.giveNames(["Claude Code"]);
  await vi.advanceTimersByTimeAsync(0);
  expect(sidecar.got).toEqual([1, "Claude Code"]);
  s.close();
});

it("closing during the wait sends nothing", async () => {
  const { s, say } = open();
  say(1);
  sidecar.becomeReady();
  s.close();
  await vi.advanceTimersByTimeAsync(2000);
  expect(sidecar.got).toEqual([]);
});
