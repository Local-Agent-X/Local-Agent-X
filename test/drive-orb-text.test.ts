import { describe, expect, it } from "vitest";
import { bubbleText, toolLabel } from "../public/js/drive-orb/text.js";

describe("drive orb pill", () => {
  it("says the computer action in words", () => {
    expect(toolLabel("computer", { action: "press", keys: ["win", "r"] })).toBe("Pressing win+r");
    expect(toolLabel("computer", JSON.stringify({ action: "type", text: "secret" }))).toBe("Typing");
    expect(toolLabel("computer", { action: "click", x: 1, y: 2 })).toBe("Clicking");
    expect(toolLabel("screen_capture", {})).toBe("Looking at the screen");
  });

  it("never shows what is being typed", () => {
    expect(toolLabel("computer", { action: "type", text: "my password" })).not.toContain("password");
  });

  it("names any other tool, and survives arguments that are not JSON", () => {
    expect(toolLabel("web_search", "{not json")).toBe("Using web search");
  });
});

describe("drive orb bubble", () => {
  it("shows a short reply whole, without markdown marks", () => {
    expect(bubbleText("**Yes**, I can  hear you")).toBe("Yes, I can hear you");
  });

  it("shows ALL of a long reply, from its first word: the bubble scrolls, nothing is cut", () => {
    const long = `The first words. ${"word ".repeat(80)}the last words`;
    const text = bubbleText(long);
    expect(text.startsWith("The first words.")).toBe(true);
    expect(text.endsWith("the last words")).toBe(true);
    expect(text).not.toContain("\u2026");
  });

  it("keeps paragraphs apart and folds the spaces inside one", () => {
    expect(bubbleText("One  line\nstill one.\n\n\nTwo.")).toBe("One line still one.\n\nTwo.");
  });
});
