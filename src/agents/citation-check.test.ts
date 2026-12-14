// A research worker's citations reached the chat unchecked; one it never
// opened or saw in a search read just like one it read (worker parity, gap 34).
import { describe, expect, it } from "vitest";
import { citationNote, normalizedLink, unseenCitations, withCitationCheck } from "./citation-check.js";

const run = [
  { role: "user", content: "Find the release date. Start from https://example.com/notes" },
  { role: "assistant", content: [{ type: "text", text: "Searching." }, { type: "tool_use", name: "web_search", input: { query: "release" } }] },
  { role: "user", content: [{ type: "tool_result", content: "1. https://news.example.org/a?id=7 — Release set" }] },
  { role: "assistant", content: [{ type: "tool_use", name: "web_fetch", input: { url: "https://Docs.Example.com/v2/" } }] },
];

describe("a research worker's citations", () => {
  it("each is looked for in what the run took in: its brief, its calls and their results", () => {
    const report = "Out on May 3 (https://docs.example.com/v2, https://news.example.org/a?id=7). See https://example.com/notes.";
    expect(unseenCitations(report, run)).toEqual({ cited: 3, unseen: [] });
    expect(citationNote(report, run)).toContain("all 3 cited link(s) appeared");
  });

  it("one that appeared nowhere is named as unsourced", () => {
    const report = "Confirmed by https://made-up.example.net/press and https://docs.example.com/v2#date.";
    expect(unseenCitations(report, run).unseen).toEqual(["https://made-up.example.net/press"]);
    expect(citationNote(report, run)).toContain("1 of 2 cited link(s) appeared nowhere");
  });

  it("a report with no links gets no note, and only a research worker's is checked", () => {
    expect(citationNote("No sources found.", run)).toBe("");
    expect(withCitationCheck("code", "see https://made-up.example.net/x", run)).toBe("see https://made-up.example.net/x");
    expect(withCitationCheck("research", "see https://made-up.example.net/x", run)).toContain("unsourced");
  });

  it("compares links without fragment, trailing slash, end punctuation or host case", () => {
    expect(normalizedLink("HTTPS://Docs.Example.COM/v2/#x.")).toBe("https://docs.example.com/v2");
  });
});
