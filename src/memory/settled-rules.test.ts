// The one wording every tool uses for a line it did not keep.
import { describe, expect, it } from "vitest";
import { settledRulesNote } from "./settled-rules.js";

const [line, other] = ["Greet Peter in Spanish", "Never greet Peter in Spanish"];

describe("settledRulesNote", () => {
  it("gives the reason the code decided on", () => {
    const why = (settled: Parameters<typeof settledRulesNote>[0][number]) => settledRulesNote([settled], `- ${line}`);
    expect(why({ line, other, outcome: "dropped" })).toMatch(/NOT kept: .*it is not proven that the user now says exactly that/);
    expect(why({ line, other, outcome: "dropped", why: "judged" })).toMatch(/NOT kept: .*The user did say it, but the file also says "Never greet Peter in Spanish"/);
    expect(why({ line, other, outcome: "both", why: "unjudged" })).toMatch(/Both kept: .*could not be judged/);
    expect(why({ line, other, outcome: "both" })).toMatch(/Both kept: .*may contradict/);
    expect(why({ line: "Lives in Austin", other: "Lives in Boise", outcome: "dropped" })).toBe('\nTaken out: "Lives in Austin". It contradicts "Lives in Boise".');
  });

  it("says a thing once, and nothing when nothing was settled", () => {
    expect(settledRulesNote([], "- x")).toBe("");
    const retired = { line: other, other: line, outcome: "retired" as const };
    expect(settledRulesNote([retired, retired], `- ${line}`)).toBe(`\nRetired "${other}": the user has now said the opposite.`);
  });
});
