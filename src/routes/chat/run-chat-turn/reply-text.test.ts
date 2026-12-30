import { describe, it, expect } from "vitest";
import { ReplyText } from "./reply-text.js";

// The server's copy of the chat reducer's tool-boundary break
// (public/js/chat-stream-reducer.js: toolsSinceText && content && !endsWith('\n')).
describe("ReplyText — a reply across tool rounds", () => {
  it("opens a new paragraph for text that follows a tool", () => {
    const r = new ReplyText();
    r.append("Let me remove it.");
    r.toolBoundary();
    r.append("Fair point.");
    expect(r.value).toBe("Let me remove it.\n\nFair point.");
  });

  it("adds no break without a tool, before any text, or after a newline", () => {
    const r = new ReplyText();
    r.toolBoundary();
    r.append("one ");
    r.append("two\n");
    r.toolBoundary();
    r.append("three");
    expect(r.value).toBe("one two\nthree");
  });

  it("ends with wrap_up's recap as its own paragraph, and is the recap alone when nothing streamed", () => {
    const r = new ReplyText();
    r.append("Ran the script.");
    r.toolBoundary();
    r.closingRecap("  The count is 41; both scratch files are deleted.  ");
    expect(r.value).toBe("Ran the script.\n\nThe count is 41; both scratch files are deleted.");

    const silent = new ReplyText();
    silent.toolBoundary();
    silent.closingRecap("The count is 41.");
    expect(silent.value).toBe("The count is 41.");

    const blank = new ReplyText();
    blank.append("Done.");
    blank.closingRecap("   ");
    expect(blank.value).toBe("Done.");
  });

  it("a replace takes the whole reply and clears a pending break", () => {
    const r = new ReplyText();
    r.append("draft");
    r.toolBoundary();
    r.set("final");
    r.append(" text");
    expect(r.value).toBe("final text");
  });

  it("takes back what was said since the mark, and opens the next paragraph for a reader told only that", () => {
    const r = new ReplyText();
    r.append("one");
    r.toolBoundary();
    r.mark();
    r.append("draft");
    expect(r.sinceMark).toBe("\n\ndraft");
    r.takeBack("two", false);
    expect(r.value).toBe("one\n\ntwo");
    r.takeBack("", true);
    expect(r.value).toBe("one\n\n");
    r.append("three");
    expect(r.value).toBe("one\n\nthree");
    r.takeBack("", false);
    expect(r.value).toBe("one");
  });

  it("adds no second break to text that brings its own, as the page adds none", () => {
    const r = new ReplyText();
    r.append("one");
    r.toolBoundary();
    r.append("\n\ntwo");
    expect(r.value).toBe("one\n\ntwo");
  });
});
