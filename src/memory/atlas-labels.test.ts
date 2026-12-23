// The atlas names a topic with the words that are common in it and rare
// elsewhere. What memory writes around a text, and the ids in it, never name one.
import { describe, expect, it } from "vitest";
import { labelClusters, topicWords } from "./atlas-labels.js";

function label(topics: string[][], topN: number): string[] {
  const counts = topics.map((texts) => {
    const m = new Map<string, number>();
    for (const t of texts) for (const w of topicWords(t)) m.set(w, (m.get(w) || 0) + 1);
    return m;
  });
  return labelClusters(counts, topics.map((t) => t.length), topN);
}

describe("topicWords", () => {
  it("drops ids, paths and addresses whole", () => {
    expect([...topicWords("chat-mxmmpqth-yogntw1 saved to C:\\Users\\sam\\notes.md for sam@example.com about kelp")])
      .toEqual(["saved", "kelp"]);
  });

  it("drops role tags, provenance tags and page headers", () => {
    const text = [
      "*Page rebuilt: 2026-11-04 (memory maintenance — each fact carries its own date below)*",
      '[user] otters eat urchins — *date unknown* (recorded 2026-07-30) [source=retained-fact trust=unknown taint=clean label="User-reported fact"]',
    ].join("\n");
    expect([...topicWords(text)]).toEqual(["otters", "eat", "urchins"]);
  });
});

describe("labelClusters", () => {
  it("names each topic by its own words, never by the format's", () => {
    expect(label([
      ["[user] one new sourdough starter", "[assistant] feed the sourdough starter"],
      ["[user] two new kelp forests", "[assistant] kelp forests shelter otters"],
    ], 2)).toEqual(["sourdough · starter", "kelp · forests"]);
  });

  it("does not say one word twice", () => {
    expect(label([["image images crop", "image images"], ["sourdough", "kelp", "otters"]], 2)[0]).toBe("image · crop");
  });

  it("gives a word two topics share to the one it fits best", () => {
    expect(label([
      ["tests commit", "tests commit", "tests"],
      ["tests server", "server", "server"],
      ["kelp"], ["otters"], ["urchins"],
    ], 2).slice(0, 2)).toEqual(["tests · commit", "server"]);
  });

  it("names a topic in another script", () => {
    expect(label([["Одалис живёт в Лиссабоне", "Одалис любит Лиссабон"], ["the sourdough starter"]], 1)[0]).toBe("одалис");
  });

  it("says so when a topic has no telling words", () => {
    expect(label([["[user] ok"], ["sourdough"]], 2)[0]).toBe("no clear topic");
  });
});
