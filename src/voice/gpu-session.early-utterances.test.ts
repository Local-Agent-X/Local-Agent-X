// Several sentences said before the sidecar is ready. It transcribes them one after the
// other, so the second final arrives while the first is being answered, and the turn
// machine ignores a final during a turn: the second sentence was lost.
import { expect, it, vi } from "vitest";
import type { GPUBridgeCallbacks } from "./gpu-bridge.js";
import type { VoiceSessionContext } from "./audio-ws.js";
import type { VoiceTurnRunner } from "./voice-session/index.js";

const sidecar = vi.hoisted(() => ({ cb: {} as GPUBridgeCallbacks, heardAll: undefined as (() => void) | undefined }));
vi.mock("./gpu-bridge.js", () => ({
  createGPUBridge: (cb: GPUBridgeCallbacks) => {
    sidecar.cb = cb;
    return {
      ready: () => new Promise(() => {}),
      feedAudio: (_f: Int16Array, onHeard?: () => void) => { sidecar.heardAll = onHeard ?? sidecar.heardAll; },
      flush: () => {}, speak: () => {}, cancelTTS: () => {}, setSttContext: () => {}, close: () => {},
      ttsSampleRate: 24000,
    };
  },
}));
vi.mock("./voice-session/settings.js", () => ({ resolveVoiceSettings: () => ({}) }));

const { createGpuSession } = await import("./gpu-session.js");

const frame = (value: number) => new Int16Array(320).fill(value); // 20 ms

function call() {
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
    sendAudio: () => {}, sendEvent: (e: { type: string }) => { events.push(e); },
  } as unknown as VoiceSessionContext;
  const s = createGpuSession(ctx, runTurn);
  const hear = (value: number, ms: number) => { for (let t = 0; t < ms; t += 20) s.onMicFrame(frame(value)); };
  const finals = () => events.filter((e) => e.type === "final").map((e) => e.text);
  return { s, hear, finals, turns };
}

function sidecarHears(text: string, meanwhile: () => void = () => {}) {
  sidecar.cb.onSpeechStart?.();
  meanwhile();
  sidecar.cb.onSpeechEnd?.();
  sidecar.cb.onFinal?.(text, 80);
}

it("two sentences said before ready both arrive, in order, and the turn answers both", async () => {
  const { s, hear, finals, turns } = call();
  hear(4000, 800); hear(40, 1000); hear(4000, 800); hear(40, 600);
  sidecar.cb.onReady?.("test-gpu");
  sidecarHears("turn on the lights");
  await vi.waitFor(() => expect(turns).toHaveLength(1));
  // Only quiet arrives live meanwhile: the user has finished talking.
  sidecarHears("and lock the door", () => hear(40, 400));
  await vi.waitFor(() => expect(turns).toHaveLength(2));
  expect(finals()).toEqual(["turn on the lights", "and lock the door"]);
  expect(turns[1]).toBe("turn on the lights and lock the door");
  s.close();
});

it("once the early audio is heard, a quiet talker does not pass on the loudness of what came before", async () => {
  const { s, hear, finals, turns } = call();
  hear(4000, 800); hear(40, 600);
  sidecar.cb.onReady?.("test-gpu");
  sidecarHears("turn on the lights");
  await vi.waitFor(() => expect(turns).toHaveLength(1));
  sidecar.heardAll?.();
  sidecarHears("someone across the room", () => hear(200, 800));
  expect(finals()).toEqual(["turn on the lights"]);
  expect(turns).toHaveLength(1);
  s.close();
});
