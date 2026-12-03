// Links never reach a voice engine as characters to spell out. GPT-Sol in voice
// mode cited its sources inline and the voice read whole search-result URLs that
// were never on screen (2026-12-02); Opus left them out, so only the model kept
// them from being spoken.
import { describe, expect, it } from "vitest";
import { cleanForTTS, linksForSpeech } from "./text-cleaning.js";

describe("linksForSpeech", () => {
  it("says a web address as its site, keeping the sentence's own punctuation", () => {
    expect(linksForSpeech("The full story is at https://www.nytimes.com/2026/12/01/tech/ai-voice.html?smid=x."))
      .toBe("The full story is at nytimes.com.");
    expect(linksForSpeech("Try www.example.org/pricing, it lists all three."))
      .toBe("Try example.org, it lists all three.");
  });

  it("says a markdown link as its label", () => {
    expect(linksForSpeech("Here's [the recall notice](https://www.fda.gov/safety/recalls/123) from today."))
      .toBe("Here's the recall notice from today.");
  });

  it("drops a citation that is only sites in parentheses", () => {
    expect(linksForSpeech("Rates were held steady ([reuters.com](https://www.reuters.com/markets/fed-holds)).")).toBe("Rates were held steady.");
    expect(linksForSpeech("Rates were held steady (reuters.com, apnews.com).")).toBe("Rates were held steady.");
  });

  it("cuts the path off an address written without a scheme", () => {
    expect(linksForSpeech("It's on bbc.co.uk/news/articles/c4g7x2 if you want it."))
      .toBe("It's on bbc.co.uk if you want it.");
  });

  it("leaves ordinary speech alone", () => {
    for (const line of [
      "Sure, so the meeting moved to 3:30, and Node.js/Deno both work.",
      "That's about 2.5 percent (give or take a little).",
      "Okay, I checked the photo, and there's no lot number on it.",
    ]) expect(linksForSpeech(line)).toBe(line);
  });
});

describe("cleanForTTS", () => {
  it("says a link as its site instead of deleting it out of the sentence", () => {
    expect(cleanForTTS("Order it at https://shop.example.com/item/42 today.")).toBe("Order it at shop.example.com today.");
  });
});
