import { describe, expect, it } from "vitest";
import { isStopCommand, voiceEvent } from "../public/js/drive-orb/voice.js";

// What the orb makes of each message the dictate-mode voice socket sends.
describe("drive orb voice events", () => {
  it("a finished sentence is a final, trimmed", () => {
    expect(voiceEvent({ type: "final", text: "  press left  " })).toEqual({ kind: "final", text: "press left" });
  });

  it("an empty sentence is nothing to send", () => {
    expect(voiceEvent({ type: "final", text: "   " })).toBeNull();
    expect(voiceEvent({ type: "final" })).toBeNull();
  });

  it("an emptied partial is the server dropping what it heard", () => {
    expect(voiceEvent({ type: "partial", text: "" })).toEqual({ kind: "dropped" });
  });

  it("words still coming are a partial", () => {
    expect(voiceEvent({ type: "partial", text: "open the" })).toEqual({ kind: "partial", text: "open the" });
  });

  it("speech starting and pausing are reported", () => {
    expect(voiceEvent({ type: "vad_speech_start" })).toEqual({ kind: "speaking" });
    expect(voiceEvent({ type: "vad_speech_end" })).toEqual({ kind: "paused" });
  });

  it.each(["voice_error", "stt_error", "whisper_error", "error"])("%s is an error with its message", (type) => {
    expect(voiceEvent({ type, message: "no model" })).toEqual({ kind: "error", message: "no model" });
  });

  it("anything else, including a reply the dictate socket should never send, is ignored", () => {
    expect(voiceEvent({ type: "assistant_delta", text: "hi" })).toBeNull();
    expect(voiceEvent({ type: "ready" })).toBeNull();
    expect(voiceEvent(null)).toBeNull();
  });
});

describe("a spoken stop", () => {
  it.each(["stop", "Stop.", "stop it!", "Cancel", " STOP NOW "])("%j stops the turn", (text) => {
    expect(isStopCommand(text)).toBe(true);
  });

  it.each(["stop at the second folder", "don't stop", "close it", ""])("%j is said to the agent instead", (text) => {
    expect(isStopCommand(text)).toBe(false);
  });
});
