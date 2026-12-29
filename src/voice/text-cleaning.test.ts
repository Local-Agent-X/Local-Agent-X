// Links never reach a voice engine as characters to spell out. GPT-Sol in voice
// mode cited its sources inline and the voice read whole search-result URLs that
// were never on screen (2026-12-02); Opus left them out, so only the model kept
// them from being spoken.
import { describe, expect, it } from "vitest";
import { cleanForTTS, cleaningSkips, englishVoiceSkips, linksForCall, linksForSpeech } from "./text-cleaning.js";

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

  it("keeps a site in parentheses: a note is heard with no page beside it, and it may be a draft's own words", () => {
    expect(linksForSpeech("Order from the shop (example.com) by Friday.")).toBe("Order from the shop (example.com) by Friday.");
    expect(linksForSpeech("Rates were held steady ([reuters.com](https://www.reuters.com/markets/fed-holds)).")).toBe("Rates were held steady (reuters.com).");
    expect(cleanForTTS("Order from the shop (https://www.example.com/a) by Friday.")).toBe("Order from the shop (example.com) by Friday.");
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

describe("linksForCall", () => {
  it("drops a citation that is only sites in parentheses", () => {
    expect(linksForCall("Rates were held steady ([reuters.com](https://www.reuters.com/markets/fed-holds)).")).toBe("Rates were held steady.");
    expect(linksForCall("Rates were held steady (reuters.com, apnews.com).")).toBe("Rates were held steady.");
  });

  it("says every other link as a note does", () => {
    expect(linksForCall("Try www.example.org/pricing (it lists all three).")).toBe("Try example.org (it lists all three).");
  });
});

describe("cleanForTTS", () => {
  it("says a link as its site instead of deleting it out of the sentence", () => {
    expect(cleanForTTS("Order it at https://shop.example.com/item/42 today.")).toBe("Order it at shop.example.com today.");
  });

  // Telegram and WhatsApp voice notes on the fallback voices lost all of these
  // without a word (2026-12-28), with a draft being read out for a yes.
  it.each(["20417", "$1500", "€12000", "José", "Müller", "山田", "(call me first if it is late in the day)", "$12.50", "-5", "+1 555 0199", "#4021", "jane_doe@example.com"])("keeps %s", (said) => {
    expect(cleanForTTS(`Send ${said} to them.`)).toBe(`Send ${said} to them.`);
  });

  it("keeps a number a line starts with", () => {
    expect(cleanForTTS("Total:\n20417. Paid.\n2.5 percent off\n- 3 left")).toBe("Total: 20417. Paid. 2.5 percent off, 3 left");
  });

  it("says all of a long text", () => {
    const text = Array.from({ length: 400 }, (_, i) => `Item ${i}.`).join(" ");
    expect(text.length).toBeGreaterThan(3_000);
    expect(cleanForTTS(text)).toBe(text);
  });

  it("takes out what only formats", () => {
    expect(cleanForTTS("## Offer\n\n**José** gets _all_ of `it` 🎉\n> quoted\n* one\n* two")).toBe("Offer. José gets all of it, quoted, one, two");
    expect(cleanForTTS("loud and clear\\. Really\\!")).toBe("loud and clear. Really!");
    expect(cleanForTTS("From Jane <jane@example.com>, $10–$15 — maybe.")).toBe("From Jane jane@example.com, $10 to $15, maybe.");
    expect(cleanForTTS("Attached: workspace/files/notes.md and C:\\Users\\me\\plan.json.")).toBe("Attached: notes.md and plan.json.");
  });

  it("reads a draft put in a fence, and leaves out code, saying so", () => {
    const draft = "Here:\n```\nHi Müller, it is $1500.\n```";
    expect(cleanForTTS(draft)).toBe("Here: Hi Müller, it is $1500.");
    expect(cleaningSkips(draft)).toBe(false);
    const code = "Run this:\n```ts\nconst a = 1;\n```\nThen stop.";
    expect(cleanForTTS(code)).toBe("Run this: Then stop.");
    expect(cleaningSkips(code)).toBe(true);
  });
});

describe("englishVoiceSkips", () => {
  it("is a script an English voice can't say, not an accent or a currency", () => {
    for (const said of ["Pay José €12000", "Müller, 20417", "it’s ½ off"]) expect(englishVoiceSkips(said), said).toBe(false);
    for (const lost of ["Meet 山田", "Привет", "שלום"]) expect(englishVoiceSkips(lost), lost).toBe(true);
  });
});
