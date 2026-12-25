// Audio that reaches a realtime call before the upstream session exists. It goes to a paid
// API, so the amount held is pinned: 17 frames (~500 ms of the browser's), not the 15 s
// the sessions that transcribe on this machine keep.
import { expect, it, vi } from "vitest";
import type { VoiceSessionContext } from "../audio-ws.js";

const upstream = vi.hoisted(() => ({ sent: [] as Int16Array[], onSessionCreated: () => {} }));
vi.mock("./openai-realtime-client.js", () => ({
  DEFAULT_MODEL: "test-model",
  DEFAULT_VOICE: "test-voice",
  VALID_VOICES: new Set(["test-voice"]),
  createRealtimeClient: (_opts: unknown, cb: { onSessionCreated: () => void }) => {
    upstream.onSessionCreated = cb.onSessionCreated;
    return { sendAudio: (f: Int16Array) => { upstream.sent.push(f); }, close: () => {} };
  },
}));

const { createRealtimeSession } = await import("./realtime-session.js");

it.each([["browser, 30 ms", 480], ["phone, 20 ms", 320]])("holds 17 frames, then sends live audio (%s)", (_name, samples) => {
  upstream.sent.length = 0;
  const ctx = { sessionId: "rt", sendAudio: () => {}, sendEvent: () => {} } as unknown as VoiceSessionContext;
  const s = createRealtimeSession({ apiKey: "test" }, ctx);
  const frame = (value: number) => new Int16Array(samples).fill(value * 100);
  for (let i = 1; i <= 40; i++) s.onMicFrame(frame(i));
  expect(upstream.sent).toHaveLength(0);
  upstream.onSessionCreated();
  expect(upstream.sent).toHaveLength(17);
  s.onMicFrame(frame(41));
  expect(upstream.sent.map((f) => f[0])).toEqual([...Array.from({ length: 17 }, (_, i) => (i + 1) * 100), 4100]);
  expect(upstream.sent.every((f) => f.length === samples * 1.5)).toBe(true);
  s.close();
});
