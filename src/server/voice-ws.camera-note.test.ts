// The line a camera watch leaves in the chat once its call has ended is the app's,
// so the gates that read what the agent asked must not take it for the agent's.
import { expect, it, vi } from "vitest";

vi.mock("../voice/audio-ws.js", () => ({ setupVoiceWebSocket: vi.fn(), setVoiceSessionFactory: vi.fn() }));
vi.mock("../voice/keep-ready.js", () => ({ startKeepVoiceReady: vi.fn() }));

import { isAppWritten } from "../harness-rows.js";
import type { Session } from "../types.js";
import { noteInChat, setCameraWatchNoter } from "../voice/voice-session/camera-watch.js";
import { setupVoiceWs } from "./voice-ws.js";

it("a camera watch's note is saved to the chat as the app's row", async () => {
  const session: Session = { id: "chat-watch", title: "t", messages: [{ role: "assistant", content: "Watching the oven." }], createdAt: 1, updatedAt: 1 };
  const saveSession = vi.fn(async () => {});
  await setupVoiceWs({
    config: {}, secretsStore: { get: () => undefined }, getOrCreateSession: () => session, saveSession, flushSession: async () => {},
  } as unknown as Parameters<typeof setupVoiceWs>[0]);
  try {
    noteInChat("chat-watch", "The camera watch ended with the call.");
    expect(session.messages.map((m) => [m.content, isAppWritten(m)])).toEqual([
      ["Watching the oven.", false], ["The camera watch ended with the call.", true],
    ]);
    expect(saveSession).toHaveBeenCalledWith(session);
  } finally {
    setCameraWatchNoter(null);
  }
});
