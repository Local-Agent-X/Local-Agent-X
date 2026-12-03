// What both speakers hand their TTS engine: whole sentences (each piece is said like a
// sentence of its own, so a comma cut sounds like a machine reading fragments), and an
// unfinished opening spoken once the stream goes quiet for OPENER_WAIT_MS, so the first
// words are never held back by a tool call. A piece cut early always ends in a clause
// mark: a cloned voice makes up an ending for a line that has none.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSentenceChunker, OPENER_WAIT_MS, openerCut } from "./sentence-chunker.js";

function chunker() {
  const spoken: string[] = [];
  return { c: createSentenceChunker((t) => spoken.push(t)), spoken };
}

afterEach(() => { vi.useRealTimers(); });

describe("sentence chunker", () => {
  it("speaks each sentence whole, commas and all", () => {
    const { c, spoken } = chunker();
    c.feed("Yeah, it's a quick way to find out. A legit company has that report ready,");
    c.feed(" and if they stall or dodge it, you know.");
    c.flushTail();
    expect(spoken).toEqual([
      "Yeah, it's a quick way to find out.",
      "A legit company has that report ready, and if they stall or dodge it, you know.",
    ]);
  });

  it("never hands the engine a web address, even one streamed across deltas", () => {
    // Both speakers (tier 4 and the GPU sidecar) speak what this chunker says, for
    // every model: GPT-Sol read whole search-result URLs aloud (2026-12-02).
    const { c, spoken } = chunker();
    c.feed("Sure, the details are at https://www.reuters.com/mar");
    c.feed("kets/fed-holds-rates-2026-12-01/. Rates stay put ([apnews.com](https://apnews.com/x)).");
    c.flushTail();
    expect(spoken).toEqual(["Sure, the details are at reuters.com.", "Rates stay put."]);
  });

  it("says nothing for a piece that was only a link", () => {
    const { c, spoken } = chunker();
    c.feed("Okay. (https://example.com/a/b)");
    c.flushTail();
    expect(spoken).toEqual(["Okay."]);
  });

  it("speaks an unfinished opening at its last clause break once the wait runs out", () => {
    vi.useFakeTimers();
    const { c, spoken } = chunker();
    c.feed("Okay, I checked the photo, and there's no lot");
    vi.advanceTimersByTime(OPENER_WAIT_MS - 1);
    expect(spoken).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(spoken).toEqual(["Okay, I checked the photo,"]);
    c.feed(" number on it. Flip one over, and look at the back.");
    c.flushTail();
    expect(spoken).toEqual(["Okay, I checked the photo,", "and there's no lot number on it.", "Flip one over, and look at the back."]);
  });

  it("starts a reply that pauses for a tool without waiting for the tool, ending the piece in a comma", () => {
    vi.useFakeTimers();
    const { c, spoken } = chunker();
    c.feed("Let me look that up");
    vi.advanceTimersByTime(OPENER_WAIT_MS);
    expect(spoken).toEqual(["Let me look that,"]);
    c.flushTail();
    expect(spoken).toEqual(["Let me look that,", "up"]);
  });

  it("speaks a piece that already ends in a clause mark as it is", () => {
    vi.useFakeTimers();
    const { c, spoken } = chunker();
    c.feed("Here's what I found:");
    vi.advanceTimersByTime(OPENER_WAIT_MS);
    expect(spoken).toEqual(["Here's what I found:"]);
  });

  it("never cuts an opening while the stream is still flowing", () => {
    vi.useFakeTimers();
    const { c, spoken } = chunker();
    c.feed("Appreciate");
    vi.advanceTimersByTime(OPENER_WAIT_MS - 50);
    c.feed(" you");
    vi.advanceTimersByTime(OPENER_WAIT_MS - 50);
    c.feed(" too, Peter.");
    vi.advanceTimersByTime(OPENER_WAIT_MS * 4);
    expect(spoken).toEqual(["Appreciate you too, Peter."]);
  });

  it("does not cut an opening that finishes in time, and a reset drops a pending one", () => {
    vi.useFakeTimers();
    const { c, spoken } = chunker();
    c.feed("Sure, ");
    c.feed("that works.");
    vi.advanceTimersByTime(OPENER_WAIT_MS * 4);
    expect(spoken).toEqual(["Sure, that works."]);
    c.reset();
    c.feed("Interrupted before");
    c.reset();
    vi.advanceTimersByTime(OPENER_WAIT_MS * 4);
    expect(spoken).toEqual(["Sure, that works."]);
  });
});

describe("openerCut", () => {
  it("cuts after the last clause break, else the last word boundary, else nowhere", () => {
    expect(openerCut("Okay, I checked, and the")).toBe("Okay, I checked, ".length);
    expect(openerCut("Let me check:")).toBe("Let me check:".length);
    expect(openerCut("I believe the answer")).toBe("I believe the ".length);
    expect(openerCut("supercalifragilistic")).toBe(-1);
  });
});
