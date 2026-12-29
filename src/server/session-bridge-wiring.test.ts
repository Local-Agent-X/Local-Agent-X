import { afterEach, describe, expect, it, vi } from "vitest";
import type { Session } from "../types.js";
import { getProvider } from "../ops/provider-matrix.js";
import { proactiveSpeakToSession, readRecentSessionMessages, sessionMessagesStamp } from "../ops/session-bridge.js";
import { registerVoiceSpeaker, unregisterVoiceSpeaker } from "../voice/proactive-registry.js";
import { wireSessionBridge } from "./session-bridge-wiring.js";

const SID = "chat-bridge-wiring";
const session: Session = { id: SID, title: "", messages: [{ role: "user", content: "set up an agent" }], createdAt: 0, updatedAt: 0 };

describe("session bridge wiring at boot", () => {
  afterEach(() => unregisterVoiceSpeaker(SID));

  it("registers the providers and reads a chat's messages from the session store", async () => {
    await wireSessionBridge({ load: (id) => (id === SID ? session : null), stampOf: (id) => (id === SID ? "1" : null) });
    expect(getProvider("cliOauthAnthropic")).toBeDefined();
    expect(readRecentSessionMessages(SID)).toEqual(session.messages);
    expect(readRecentSessionMessages("unknown")).toEqual([]);
  });

  it("reads no messages when the store throws", async () => {
    const load = vi.fn(() => { throw new Error("disk"); });
    await wireSessionBridge({ load, stampOf: () => null });
    expect(readRecentSessionMessages(SID)).toEqual([]);
    expect(load).toHaveBeenCalledWith(SID);
  });

  it("cannot tell a chat's stamp when the store throws, as for an id no file can have", async () => {
    await wireSessionBridge({ load: () => null, stampOf: () => { throw new Error("ERR_INVALID_ARG_VALUE"); } });
    expect(sessionMessagesStamp("a\0b")).toBeUndefined();
  });

  it("speaks a finished op's line into the chat's active voice session", async () => {
    await wireSessionBridge({ load: () => null, stampOf: () => null });
    expect(proactiveSpeakToSession(SID, "done")).toBe(false);
    const speak = vi.fn();
    registerVoiceSpeaker(SID, speak);
    expect(proactiveSpeakToSession(SID, "done")).toBe(true);
    expect(speak).toHaveBeenCalledWith("done", undefined);
  });
});
