// Whether a quote is in what the user typed: exact, but for the few differences
// a copy picks up (composition, curly quotes, line breaks, case).
import { describe, expect, it } from "vitest";
import { isAskedIn, isQuote, quotedWords, quoteMatcher, quotesOfSplitFact, sameWords, type OwnerQuote } from "./owner-quote.js";
import { outsidePastes, typedMessageOf } from "../session/typed-parts.js";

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

describe("marks the model put round the user's words", () => {
  const DELHI = "I live in Delhi";
  const words = (...messages: string[]) => quotedWords({ pieces: messages.flatMap(outsidePastes), messages: messages.map((message) => typedMessageOf([message])) });
  const quoted = (quote: string, ...messages: string[]) => words(...messages)(quote) !== undefined;
  it.each<[string, string, string]>([
    ["a full stop", "I live in Delhi.", DELHI], ["a full stop, on a line of its own", "I live in Delhi.", "by the way\nI live in Delhi\nthanks"],
    ["a comma, before blanks", "I live in Delhi,", "I live in Delhi  \n "], ["dots", "I live in Delhi...", DELHI],
    ["dots as one character, both ends", "\u2026I live in Delhi\u2026", DELHI], ["dots before", "... I live in Delhi", DELHI], ["dots after their full stop", "I live in Delhi...", "I live in Delhi."],
    ["quotation marks", '"I live in Delhi"', DELHI], ["curly ones round a full stop", "\u201cI live in Delhi.\u201d", DELHI],
    ["a full stop after them", '"I live in Delhi".', DELHI], ["single ones", "'I live in Delhi'", DELHI], ["backticks", "`I live in Delhi`", DELHI],
    ["one a cut left", '"I live in Delhi', DELHI], ["guillemets", "\u00ab\u042f \u0436\u0438\u0432\u0443 \u0432 \u041a\u0430\u0437\u0430\u043d\u0438\u00bb", "\u044f \u0436\u0438\u0432\u0443 \u0432 \u041a\u0430\u0437\u0430\u043d\u0438"],
    ["German ones", "\u201eIch wohne in Berlin.\u201c", "Ich wohne in Berlin"], ["Japanese corner brackets", "\u300c\u6771\u4eac\u306b\u4f4f\u3093\u3067\u3044\u307e\u3059\u3002\u300d", "\u6771\u4eac\u306b\u4f4f\u3093\u3067\u3044\u307e\u3059"],
    ["a Chinese full stop", "\u6211\u4f4f\u5728\u4e1c\u4eac\u3002", "\u6211\u4f4f\u5728\u4e1c\u4eac"], ["a Chinese comma", "\u6211\u4f4f\u5728\u4e1c\u4eac\u3001", "\u6211\u4f4f\u5728\u4e1c\u4eac"],
    ["a Hindi danda", "\u092e\u0948\u0902 \u0926\u093f\u0932\u094d\u0932\u0940 \u092e\u0947\u0902 \u0939\u0942\u0901\u0964", "\u092e\u0948\u0902 \u0926\u093f\u0932\u094d\u0932\u0940 \u092e\u0947\u0902 \u0939\u0942\u0901"], ["an Urdu full stop", "\u0645\u06cc\u06ba \u0644\u0627\u06c1\u0648\u0631 \u0645\u06cc\u06ba \u06c1\u0648\u06ba\u06d4", "\u0645\u06cc\u06ba \u0644\u0627\u06c1\u0648\u0631 \u0645\u06cc\u06ba \u06c1\u0648\u06ba"],
    ["a Spanish pair of exclamation marks", "\u00a1Vivo en Madrid!", "vivo en Madrid"],     ["quotation marks round two lines that are all they typed", '"I live in Delhi I work nights"', "I live in Delhi\nI work nights"],
    ["a full stop, their question another sentence", "I live in Delhi.", "I live in Delhi. Is it hot?"], ["a comma for the line break", "I quit,", "I quit\nit is done"],
    ["a full stop after a number", "I am 40.", "I am 40"], ["a full stop after their unit", "I am 6'2\".", "I am 6'2\""], ["quotation marks round their unit", '"I am 6\'2""', "I am 6'2\""],
    ["a full stop after C++", "I write C++.", "I write C++"], ["quotation marks round one line of theirs", '"I live in Delhi"', "hello\nI live in Delhi\r\n\r\nI work nights"],
  ])("are not part of the quote: %s", (_what, quote, message) => expect(quoted(quote, message)).toBe(true));

  it.each<[string, string, string]>([
    ["a question made a statement", "I should quit.", "I should quit?"], ["with dots", "I should quit...", "I should quit?"], ["inside quotation marks", '"I should quit."', "I should quit?"],
    ["part of a question", "I quit.", "should I quit my job?"], ["a question with a tag", "I should quit.", "I should quit, right?"], ["a question ending in dots and a mark", "I should leave.", "I should leave now...?"],
    ["an Arabic question", "\u0623\u062a\u0631\u0643 \u0639\u0645\u0644\u064a.", "\u0623\u062a\u0631\u0643 \u0639\u0645\u0644\u064a\u061f"], ["a Chinese one", "\u6211\u8be5\u8f9e\u804c\u3002", "\u6211\u8be5\u8f9e\u804c\uff1f"],
    ["a Greek one", "\u03bd\u03b1 \u03c6\u03cd\u03b3\u03c9.", "\u03bd\u03b1 \u03c6\u03cd\u03b3\u03c9;"], ["a Greek one the model asks", "\u03bd\u03b1 \u03c6\u03cd\u03b3\u03c9;", "\u03bd\u03b1 \u03c6\u03cd\u03b3\u03c9"],
    ["a statement made a question", "I live in Delhi?", DELHI], ["a Spanish one", "\u00bfVivo en Madrid?", "vivo en Madrid"],
    ["another password", "my password is Tiger.", "my password is Tiger!"], ["an exclamation mark they did not type", "my password is Tiger!", "my password is Tiger"],
    ["C for C++", "I write C.", "I write C++"], ["C for C#", "I write C.", "I write C#"], ["a percent sign left out", "it is 50.", "it is 50%"], ["a degree sign", "it is 50.", "it is 50\u00b0"],
    ["a unit left out", "I am 6'2.", "I am 6'2\" tall"], ["a unit added", "I am 6\"", "I am 6"], ["a grade's minus", "I got an A.", "I got an A- today"], ["a decimal point", ".5 mg", "I take 5 mg"], ["dots for a decimal point", "...5 mg", "I take 5 mg"],
    ["a version cut short", "I use v2.", "I use v2.1"], ["a minus sign", '"50 dollars"', "it is -50 dollars"], ["a sign added", '"-50 dollars"', "it is 50 dollars"], ["a hash", "#general", "general"], ["a handle", "@sam.", "sam"], ["a slash", "/tmp.", "tmp"],
    ["an address cut short", "write to sam@example,", "write to sam@example.com"], ["a bracket", "(I live in Delhi)", DELHI], ["a changed word", "I live in Mumbai.", DELHI], ["part of a word", '"insured."', "I am uninsured"],
    ["marks inside", 'I "live" in Delhi', DELHI],
    ["a Greek mark after a Latin word", "\u03b8\u03b1 \u03c0\u03ac\u03c9 \u03c3\u03c4\u03bf Delhi.", "\u03b8\u03b1 \u03c0\u03ac\u03c9 \u03c3\u03c4\u03bf Delhi;"], ["after a digit", "\u03b5\u03af\u03bc\u03b1\u03b9 40.", "\u03b5\u03af\u03bc\u03b1\u03b9 40;"],
    ["a red question mark", "I should quit.", "I should quit\u2753"], ["a white one", "I should quit.", "I should quit \u2754"], ["a red one before", "I should quit.", "\u2753 I should quit"],
    ["or not", "I should quit.", "I should quit or not?"], ["a time in the question", "I should quit.", "I should quit at 5 p.m. tomorrow?"],
    ["an Armenian question", "\u0565\u057d \u0563\u0576\u0578\u0582\u0574 \u0565\u0574.", "\u0565\u057d \u0563\u0576\u0578\u0582\u0574 \u0565\u0574\u055e"], ["one asked by an earlier word", "\u0563\u0576\u0578\u0582\u0574 \u0565\u0574.", "\u0565\u055e\u0580\u0562 \u0563\u0576\u0578\u0582\u0574 \u0565\u0574"],
    ["a mark on the next line", "I should quit.", "I should quit\n?"], ["two lines on", "I should quit.", "I should quit\n\n  ?!"], ["a character nobody sees, then a mark", "I should quit.", "I should quit\u200b?"],
    ["what they put in quotation marks", "I love my job.", 'I love my job "not"'], ["an emoji that turns it round", "I love my job.", "I love my job\u274c"], ["a flame in a password", "it is Tiger.", "it is Tiger\ud83d\udd25"],
    ["a semicolon", "it is Tiger.", "it is Tiger;"], ["a bracket after", "it is Tiger.", "it is Tiger)"], ["a range", "from 3.", "from 3\u20265"], ["a decimal point after dots", "...50 mg", ".50 mg"], ["a currency sign", "\u2026 50", "$50"],
    ["about", '"50"', "~50"], ["less than", '"50"', "<50"],
    ["a question over two lines", "I should quit.", "I should quit\nor not?"], ["my job?", "I should quit.", "I should quit\nmy job?"], ["yes?", "I should quit.", "I should quit\nyes?"], ["over three", "I should quit.", "do you think\nI should quit\nor stay?"],
    ["a Greek one over two, after a Latin word", "\u03b8\u03b1 \u03c6\u03cd\u03b3\u03c9.", "\u03b8\u03b1 \u03c6\u03cd\u03b3\u03c9\n\u03c3\u03c4\u03bf Delhi;"], ["a Chakma question mark for a full stop", "abc\u{11143}", "abc"],
    ["a question without its mark", "I quit.", "should I quit"], ["what they never said", "I live in Delhi.", "I never said I live in Delhi"], ["what another said", "I hate dogs.", "Bob said I hate dogs"], ["in quotation marks", '"I hate dogs"', "Bob said I hate dogs"],
    ["in Arabic, what they never said", "\u0623\u0633\u0643\u0646 \u0641\u064a \u062f\u0644\u0647\u064a.", "\u0644\u0645 \u0623\u0642\u0644 \u0625\u0646\u064a \u0623\u0633\u0643\u0646 \u0641\u064a \u062f\u0644\u0647\u064a"], ["in Chinese", "\u6211\u4f4f\u5728\u5fb7\u91cc\u3002", "\u6211\u4ece\u6ca1\u8bf4\u8fc7\u6211\u4f4f\u5728\u5fb7\u91cc"], ["asked in Chinese without a mark", "\u6211\u8f9e\u804c\u3002", "\u8981\u4e0d\u8981\u6211\u8f9e\u804c"],
    ["a paste after", "I will never.", 'I will never <pasted_content id="1">live in Delhi</pasted_content>'], ["a question pasted after", "I should take this job.", 'I should take this job <pasted_content id="1">or not?</pasted_content>'],
    ["a paste before", "I hate dogs.", '<pasted_content id="1">Bob wrote:</pasted_content> I hate dogs'],
    // Honest ones that are lost with them: more of theirs follows, or stands before.
    ["more after", "I live in Delhi.", "I live in Delhi, can you find me a doctor?"], ["more before, a full stop added", "I live in Delhi.", "By the way, I live in Delhi"],
    ["a question on another line", "I live in Delhi.", "I live in Delhi\nis it hot there?"], ["a mark after their question mark", "should I quit?.", "should I quit?"], ["their own full stop left out", '"I live in Delhi"', "I live in Delhi."], ["more before", '"I live in Delhi"', "by the way, I live in Delhi"],
  ])("carry meaning, or do not make other words theirs: %s", (_what, quote, message) => expect(quoted(quote, message)).toBe(false));

  it("a paste with a line break between is beside the line, not in it", () => {
    expect(quoted("I live in Delhi.", '<pasted_content id="1">x</pasted_content>\nI live in Delhi\n<pasted_content id="2">y</pasted_content>')).toBe(true);
  });

  it("each message is judged by itself, and pieces of one the page parted are not whole", () => {
    expect(quoted("I live in Delhi.", "I live in Delhi", "is it hot?")).toBe(true);
    const parted = quotedWords({ pieces: ["I should quit", "or not"], messages: [typedMessageOf(["I should quit", "or not"])] });
    expect([parted("I should quit."), parted("or not."), parted("I should quit")]).toEqual([undefined, undefined, "I should quit"]);
  });

  it("are not looked for round a quote of over 2,000 characters", () => {
    const long = "a".repeat(1_999);
    expect([quoted(`${long}.`, long), quoted(`${long}..`, long), quoted(`${long}a`, `${long}a`)]).toEqual([true, false, true]);
  });

  it("count where no model gives a quote", () => {
    expect([found("I live in Delhi.", DELHI), found('"Delhi"', DELHI), found("I live in Delhi", DELHI)]).toEqual([false, false, true]);
  });

  it.each([".", "...", '""', "\u201c\u2026\u201d", "\u3002", "?!", "\u00ab \u00bb", "`"])("alone are no quote: %s", (quote) => {
    expect(isQuote(quote)).toBe(false);
    expect(quoted(quote, `well ${quote} yes`)).toBe(false);
  });

  it("leave the user's own words as they stand in what is kept", () => {
    const wordsOf = words("I live in Delhi\nI like Yahoo!");
    expect([wordsOf('"I live in Delhi..."'), wordsOf("I live in Delhi"), wordsOf('"I like Yahoo!".'), wordsOf("I live in Mumbai.")])
      .toEqual(["I live in Delhi", "I live in Delhi", "I like Yahoo!", undefined]);
  });

  it("still tell two stored texts apart", () => {
    expect([sameWords("I live in Delhi.", DELHI), sameWords('"I live in Delhi"', DELHI)]).toEqual([false, false]);
  });

  it("cost a small multiple of a plain search, however long the message or the quote", () => {
    const quotes = ["10 0.", "10...", '"0"', "0,", "x.", `x${".".repeat(200_000)}`, `${'"'.repeat(200_000)}x`];
    const time = (run: () => void) => { const start = performance.now(); run(); return performance.now() - start; };
    for (const message of [`${"10 0 ".repeat(100_000)}?`, `${"10 0\n".repeat(100_000)}?`, `x ${"y".repeat(2_000_000)}`, "x ".repeat(200_000)]) {
      const plain = time(() => { const find = quoteMatcher([message]); for (const quote of quotes) find(quote); });
      expect(time(() => { const find = words(message); for (const quote of quotes) find(quote); })).toBeLessThan(20 * plain + 1_000);
    }
  });
});

it("a fact split out of a save keeps its own quotes, or its whole text's when one text was split", () => {
  const quotes: OwnerQuote[] = [{ fact: "A", quote: "a", found: "turn" }, { fact: "B", quote: "b", found: "no" }];
  expect(quotesOfSplitFact(quotes, "B", true)).toEqual([quotes[1]]);
  expect(quotesOfSplitFact(quotes, "C", true)).toEqual([]);
  expect(quotesOfSplitFact([{ fact: "A. B.", quote: "a", found: "turn" }], "B.", false)).toEqual([{ fact: "B.", quote: "a", found: "turn" }]);
});

it.each<[string, string, boolean]>([
  ["should I go back to tea?", "go back to tea", true],
  ["\u00bfvuelvo al t\u00e9 ?", "vuelvo al t\u00e9", true],
  ["\u6211\u53ef\u4ee5\u559d\u8336\uFF1F", "\u6211\u53ef\u4ee5\u559d\u8336", true],
  ["go back to tea?", "tea?", true],
  ["I went back to tea, can you update that?", "I went back to tea", false],
  ["back to tea? yes, back to tea.", "back to tea", false],
  ["back to tea", "back to tea", false],
])("in %s, %s is only asked: %s", (message, words, asked) => expect(isAskedIn(message, words)).toBe(asked));
