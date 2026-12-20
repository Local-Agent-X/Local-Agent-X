import { describe, expect, it } from "vitest";
import { askLine, bubbleText, toolLabel } from "../public/js/drive-orb/text.js";

describe("drive orb pill", () => {
  it("says the computer action in words", () => {
    expect(toolLabel("computer", { action: "press", keys: ["win", "r"] })).toBe("Pressing win+r");
    expect(toolLabel("computer", JSON.stringify({ action: "type", text: "secret" }))).toBe("Typing");
    expect(toolLabel("computer", { action: "click", x: 1, y: 2 })).toBe("Clicking");
    expect(toolLabel("computer", { action: "click", control: "Equals" })).toBe("Clicking Equals");
    expect(toolLabel("computer", { action: "controls" })).toBe("Reading the window");
    expect(toolLabel("screen_capture", {})).toBe("Looking at the screen");
    expect(toolLabel("computer", { action: "open_app", name: "Word" })).toBe("Opening Word");
    expect(toolLabel("computer", { action: "switch_to", name: "Chrome" })).toBe("Switching to Chrome");
    expect(toolLabel("computer", { action: "switch_to", name: "a very long window title that goes on" })).toBe("Switching to a very long window\u2026");
    expect(toolLabel("computer", { action: "wait", ms: 2000 })).toBe("Waiting");
    expect(toolLabel("voice_visual", { kind: "emoji", value: "🍆" })).toBe("Drawing on the orb");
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

describe("drive orb question", () => {
  it("asks the card's question and nothing after it", () => {
    expect(askLine("Should I click “Buy now”? Click at the Buy now button in Edge.")).toBe("Should I click “Buy now”?");
  });

  it("falls back to the first sentence of a card that asks no question", () => {
    expect(askLine("The active autonomy profile says ask. computer: {}")).toBe("The active autonomy profile says ask.");
    expect(askLine("")).toBe("Should I go ahead?");
  });
});
