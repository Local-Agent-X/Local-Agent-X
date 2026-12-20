// The in-process speaker (tier4-speaker.ts) says a turn in the voice it was given
// for that turn (a room agent's line), and the next turn in the session's own again.
import { describe, expect, it } from "vitest";
import { createTier4Speaker } from "./tier4-speaker.js";

describe("the in-process speaker's voice per turn", () => {
  it("passes a turn's voice to the engine, and drops it at the next reset", () => {
    const said: Array<{ text: string; voice?: string }> = [];
    const speaker = createTier4Speaker(() => ({ speak: (text: string, opts?: { voice?: string }) => { said.push({ text, ...(opts?.voice ? { voice: opts.voice } : {}) }); } }));
    speaker.reset();
    speaker.useVoice?.("bf_emma");
    speaker.feed("The labels are ready.");
    speaker.flushTail();
    speaker.reset();
    speaker.feed("Anything else?");
    speaker.flushTail();
    expect(said).toEqual([{ text: "The labels are ready.", voice: "bf_emma" }, { text: "Anything else?" }]);
  });
});
