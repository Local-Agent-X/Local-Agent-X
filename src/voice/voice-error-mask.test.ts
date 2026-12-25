// A voice provider's error arrives on its websocket and goes to the user as an
// event: OpenAI Realtime quotes the key it refused.
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

const sockets: EventEmitter[] = [];
vi.mock("ws", () => ({
  default: class extends EventEmitter {
    static OPEN = 1;
    readyState = 1;
    constructor() { super(); sockets.push(this); }
    send(): void { /* nothing listens */ }
    close(): void { /* nothing to close */ }
  },
}));
vi.mock("../session/private-session.js", () => ({ refuseCloudModelSend: () => {} }));

import { maskEventErrors } from "./audio-ws.js";
import { createRealtimeSession } from "./realtime/realtime-session.js";

afterEach(() => { sockets.length = 0; });

describe("a voice provider's error", () => {
  it("reaches the user with the key it quotes masked", () => {
    const sent: Array<Record<string, unknown>> = [];
    const ctx = { sessionId: "s", device: "desktop", sendAudio: () => {}, sendEvent: (e: Record<string, unknown>) => { sent.push(e); } };
    const session = createRealtimeSession({ apiKey: "test" }, ctx as never);
    sockets[0].emit("message", JSON.stringify({ type: "session.created" }));
    sockets[0].emit("message", JSON.stringify({ type: "error", error: { message: "Incorrect API key provided: Zq8Rk2Wm5Tn9Xc4Vb7Lp." } }));
    expect(sent).toContainEqual({ type: "voice_error", message: "Incorrect API key provided: [REDACTED]." });
    session.close();
  });

  it("is masked in every event the voice socket sends, and nothing else is touched", () => {
    expect(maskEventErrors({ type: "tts_fallback", from: "a", to: "b", reason: "401 Bearer Zq8Rk2Wm" })).toEqual({ type: "tts_fallback", from: "a", to: "b", reason: "401 Bearer [REDACTED]" });
    const words = { type: "partial", text: "Bearer Zq8Rk2Wm" };
    expect(maskEventErrors(words)).toBe(words);
  });
});
