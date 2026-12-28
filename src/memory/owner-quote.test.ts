// Whether a quote is in what the user typed: exact, but for the few differences
// a copy picks up (composition, curly quotes, line breaks, case).
import { describe, expect, it } from "vitest";
import { isQuote, quoteMatcher, quotesOfSplitFact, type OwnerQuote } from "./owner-quote.js";

const found = (quote: string, ...messages: string[]) => quoteMatcher(messages)(quote);

describe("a quote in what the user typed", () => {
  it.each<[string, string, string]>([
    ["word for word", "I moved to Boston", "By the way, I moved to Boston last week."],
    ["another case", "i MOVED to boston", "I moved to Boston"],
    ["a line break and extra spaces as one space", "I moved to Boston", "I  moved\r\n to\u00a0Boston"],
    ["curly quotes as straight ones, either way", "don't say \"hi\"", "Please don\u2019t say \u201chi\u201d"],
    ["straight in the message, curly in the quote", "don\u2019t say \u201chi\u201d", "Please don't say \"hi\""],
    ["an accent typed as a separate mark", "caf\u00e9", "the cafe\u0301 downstairs"],
    ["a capital that lowers into two parts", "\u0130stanbul", "I live in \u0130stanbul"],
    ["a last sigma as any other, as a capital lowers to either", "ο δρομοσ", "Ο ΔΡΟΜΟΣ είναι μακρύς"],
    ["part of a word whose last letter is a sigma", "δρόμοσ", "ο δρόμος"],
    ["Russian", "я живу в казани", "Привет! Я живу в Казани."],
    ["Chinese, one character", "茶", "我喜欢喝茶"],
    ["Japanese", "東京に住んでいます", "私は東京に住んでいます。"],
  ])("matches %s", (_name, quote, message) => expect(found(quote, message)).toBe(true));

  it.each<[string, string, string]>([
    ["one word changed", "I moved to Denver", "I moved to Boston"],
    ["a word left out", "I to Boston", "I moved to Boston"],
    ["other punctuation", "I moved, to Boston", "I moved to Boston"],
    ["the bare letter for an accented one", "cafe", "the cafe\u0301 downstairs"],
    ["i for a dotted capital İ", "istanbul", "I live in \u0130stanbul"],
    ["a zero-width space in the message", "moved to", "moved\u200b to"],
    ["U+FEFF as a space", "moved to", "moved\ufeffto"],
    ["full case folding", "STRASSE", "die straße"],
  ])("does not match %s", (_name, quote, message) => expect(found(quote, message)).toBe(false));

  it("never matches across two messages", () => {
    expect(found("Boston in May", "I moved to Boston", "in May")).toBe(false);
    expect(found("in May", "I moved to Boston", "in May")).toBe(true);
  });

  it("reads a missing, empty or blank quote as none", () => {
    for (const none of [undefined, null, "", " \n\t", 7, ["a"]]) expect(isQuote(none)).toBe(false);
    expect(found(" ", "a b")).toBe(false);
  });
});

it("a fact split out of a save keeps its own quotes, or its whole text's when one text was split", () => {
  const quotes: OwnerQuote[] = [{ fact: "A", quote: "a", found: "turn" }, { fact: "B", quote: "b", found: "no" }];
  expect(quotesOfSplitFact(quotes, "B", true)).toEqual([quotes[1]]);
  expect(quotesOfSplitFact(quotes, "C", true)).toEqual([]);
  expect(quotesOfSplitFact([{ fact: "A. B.", quote: "a", found: "turn" }], "B.", false)).toEqual([{ fact: "B.", quote: "a", found: "turn" }]);
});
