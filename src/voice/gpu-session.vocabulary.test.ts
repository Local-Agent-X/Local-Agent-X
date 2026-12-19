// A Handler-mode orb's listening session (hello vocabulary "handler") gives the GPU
// sidecar the names of the apps and windows once the sidecar is up; any other
// session, and a phone that transcribes on-device, sends none.
import { describe, expect, it, vi } from "vitest";
import type { VoiceSessionContext } from "./audio-ws.js";

const sent: Array<readonly string[]> = [];
let resolveReady: () => void = () => {};
vi.mock("./gpu-bridge.js", () => ({
  createGPUBridge: () => {
    // One promise, as the real bridge's ready() returns every time it is asked.
    const ready = new Promise<void>((r) => { resolveReady = r; });
    return {
      ready: () => ready,
      feedAudio: () => {}, flush: () => {}, speak: () => {}, cancelTTS: () => {}, reset: () => {},
      setSttContext: () => {},
      setSttVocabulary: (words: readonly string[]) => { sent.push(words); },
      close: () => {},
      ttsSampleRate: 24000, micSampleRate: 16000,
    };
  },
}));
vi.mock("./voice-session/settings.js", () => ({ resolveVoiceSettings: () => ({}) }));
vi.mock("./stt-vocabulary.js", () => ({
  sttVocabularyFor: async (ctx: Pick<VoiceSessionContext, "vocabulary">) => ctx.vocabulary === "handler" ? ["Claude Code", "qBittorrent"] : [],
}));

const { createGpuSession } = await import("./gpu-session.js");

async function open(fields: Partial<VoiceSessionContext>): Promise<() => void> {
  sent.length = 0;
  const ctx = {
    sessionId: `orb-ears-${Math.random()}`, mode: "dictate", sendAudio: () => {}, sendEvent: () => {}, ...fields,
  } as unknown as VoiceSessionContext;
  const s = createGpuSession(ctx, async ({ history }) => ({ assistantText: "", updatedHistory: history }));
  resolveReady();
  await new Promise((r) => setTimeout(r, 0));
  return () => s.close();
}

describe("gpu session vocabulary", () => {
  it("sends Handler mode's names once the sidecar is ready", async () => {
    const close = await open({ vocabulary: "handler" });
    expect(sent).toEqual([["Claude Code", "qBittorrent"]]);
    close();
  });

  it("sends none for a session that asked for no names", async () => {
    const close = await open({});
    expect(sent).toEqual([]);
    close();
  });

  it("sends none when the phone transcribes on-device", async () => {
    const close = await open({ vocabulary: "handler", clientStt: true });
    expect(sent).toEqual([]);
    close();
  });
});
