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

it.each([
  ["insured", "I am uninsured right now", false], ["insured", "I am insured, right now", true], ["48", "the code is 1482", false],
  ["art", "start", false], ["жив", "я живу в Казани", false], ["я живу", "я живу в Казани", true], ["행복", "불행복 해요", false],
  ["work", "homework, then work", true], ["\u0928", "\u0928\u0940\u0932", false], ["cafe", "cafe\u0301s", false],
  ["I can", "I can't swim", false], ["I can", "I can\u2019t swim", false], ["smoker", "I am a non-smoker", false], ["smoker", "a non\u2011smoker", false],
  ["5 mg a day", "I take 2.5 mg a day", false], ["2", "2.5 mg", false], ["5", "it is 2,5 kg", false], ["2.5 mg", "I take 2.5 mg", true], ["3", "I have 3, maybe 4", true],
  ["smoker", "a 'smoker' then", true], ["dogs", "the dogs' food", true], ["always", "nights \u2014 always", true], ["Delhi", "Delhi, India", true], ["can't", "I can\u2019t swim", true],
  ["50", "my balance is -50 dollars", false], ["50 dollars", "it is \u221250 dollars", false], ["-50 dollars", "my balance is -50 dollars", true], ["2 mg", "I take 1/2 mg", false],
  ["1/2 mg", "I take 1/2 mg", true], ["5 mg", "I take 3-5 mg", false], ["5 mg", "I take 3\u20135 mg", false], ["5 mg", "I take 3\u20145 mg", false], ["3", "I take 3\u20135 mg", false],
  ["30 today", "call at 10:30 today", false], ["smoker", "I am a non\u2013smoker", false], ["1,000 dollars", "I have 1,000 dollars", true], ["I live in Delhi", "'I live in Delhi' is what I said", true],
  ["$50 a month", "I pay -$50 a month", false], ["\u20AC50", "it is \u2212\u20AC50", false], ["-$50", "I pay -$50 a month", true], ["$50", "I paid $50", true],
  ["1/2 mg", "I take 1 1/2 mg", false], ["\u00BD mg", "I take 1 \u00BD mg", false], ["1 1/2 mg", "I take 1 1/2 mg", true], ["1/2 mg", "I take 1/2 mg", true],
  ["000 dollars", "I have 10 000 dollars", false], ["10", "I have 10 000 dollars", false], ["10 000 dollars", "I have 10 000 dollars", true], ["000 000", "I have 1 000 000", false],
  ["500 euros", "I have 1\u00A0500 euros", false], ["300 people", "in 2024 300 people came", true], ["5 cats", "I have 2 dogs, 5 cats", true],
  ["I left", "nights\u2014I left", true], ["50 dollars", "I paid $50 dollars", true],
  // No space says where a word ends in these.
  ["我住在东京", "我住在东京做护士", true], ["東京に住んで", "東京に住んでいます", true], ["\u0E1C\u0E21\u0E0A\u0E2D\u0E1A", "\u0E1C\u0E21\u0E0A\u0E2D\u0E1A\u0E01\u0E32\u0E41\u0E1F", true], ["\u0E17", "\u0E17\u0E35\u0E48", false],
])("%j in %j as whole words: %s", (quote, message, found) => {
  expect(quoteMatcher([message])(quote)).toBe(found);
});

it("a fact split out of a save keeps its own quotes, or its whole text's when one text was split", () => {
  const quotes: OwnerQuote[] = [{ fact: "A", quote: "a", found: "turn" }, { fact: "B", quote: "b", found: "no" }];
  expect(quotesOfSplitFact(quotes, "B", true)).toEqual([quotes[1]]);
  expect(quotesOfSplitFact(quotes, "C", true)).toEqual([]);
  expect(quotesOfSplitFact([{ fact: "A. B.", quote: "a", found: "turn" }], "B.", false)).toEqual([{ fact: "B.", quote: "a", found: "turn" }]);
});
