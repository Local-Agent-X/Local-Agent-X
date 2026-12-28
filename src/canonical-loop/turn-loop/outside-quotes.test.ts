// What an agent quotes is someone else's words: the checks that read its
// closing words as its own leave it out, and nothing more.
import { describe, expect, it } from "vitest";
import { deadEndClose } from "./dead-end-close.js";
import { namedNextStep } from "./named-next-step.js";
import { outsideQuotes } from "./outside-quotes.js";
import { narrationPromisesFollowup } from "./p1-followup-detector.js";

const WORDS = "I will check it myself, I haven't built it";
const QUOTED: Array<[string, string]> = [
  ["straight", `You said "${WORDS}".`],
  ["straight, in a script without spaces", `你说"${WORDS}"，所以没有运行。`],
  ["straight, bold", `You said **"${WORDS}"**.`],
  ["curly", `You said “${WORDS}”.`],
  ["Swedish", `Du sa ”${WORDS}”.`],
  ["guillemets", `Вы написали «${WORDS}».`],
  ["guillemets, inward", `Du sagtest »${WORDS}«.`],
  ["corner brackets", `「${WORDS}」とのことです。`],
  ["white corner brackets", `『${WORDS}』とのことです。`],
  ["German low", `Du sagtest „${WORDS}“.`],
  ["Polish low", `Napisałeś „${WORDS}”.`],
  ["over two lines", `You said "Leave it.\n${WORDS}".`],
  ["block quote", `You said:\n\n> Leave it.\n> ${WORDS}\n\nSo it is unchecked.`],
  ["with code in it", `You said "leave \`npm test\`, ${WORDS}".`],
  ["with code at a line's start", `You said "leave\n\`npm test\`. ${WORDS}".`],
  ["around a mark talked about", `You said "keep the '"' mark. ${WORDS}".`],
  ["in a list item", `- Parser fixed\n- You said "${WORDS}"\n- Unchecked`],
  ["inside a callout", `> [!NOTE]\n> You said "${WORDS}".`],
  ["a block quote after a callout", `> [!TIP]\n> Parser fixed.\n\n> ${WORDS}`],
  ["two thousand characters", `You said "${WORDS}${"x".repeat(2_000 - WORDS.length)}".`],
];
const NOT_QUOTED: Array<[string, string]> = [
  ["no marks", `Done. ${WORDS}`],
  ["a stray opening mark", `The title is "Parser. ${WORDS}`],
  ["a stray curly mark", `The title is “Parser. ${WORDS}`],
  ["a stray guillemet", `Заголовок «Парсер. ${WORDS}`],
  ["inches", `The 6" pipe fits. ${WORDS} with the 8" one.`],
  ["between two quotes", `"Parser" is fixed. ${WORDS} for "Lexer" next.`],
  ["between two curly quotes", `“Parser” is fixed. ${WORDS} for “Lexer” next.`],
  ["marks in two paragraphs", `The title is "Parser.\n\n${WORDS} for Lexer".`],
  ["apostrophes", `It's the user's parser. ${WORDS}, it's next.`],
  ["single quotes", `You said '${WORDS}'.`],
  ["a sign, not a block quote", `a > b. ${WORDS}`],
  ["marks in code", `Escaped the \`"\` in the CSV writer. ${WORDS} with a \`"\` in a field.`],
  ["marks in single quotes", `Replaced '"' with ''. ${WORDS} for the other '"' uses.`],
  ["marks in a pattern", `The pattern \`/"/g\` was wrong. ${WORDS} with \`/"/\`.`],
  ["marks in a pattern, no code span", `The pattern /"/g was wrong. ${WORDS} with /"/.`],
  ["escaped marks", `Fixed the \\" escape. ${WORDS} with \\" in the name.`],
  ["curly marks in code", `Dropped \`“\` there. ${WORDS} for \`”\` too.`],
  ["marks in two fences", `\`\`\`\necho "\n\`\`\`\n${WORDS}\n\`\`\`\n" done\n\`\`\``],
  ["marks either side of a fence", `The title is "Parser\n\`\`\`js\nlet a\n\`\`\`\n${WORDS} for Lexer".`],
  ["marks in two list items", `- Renamed "A\n- ${WORDS}\n- Wrote B"`],
  ["marks in two numbered items", `1. Renamed "A\n2. ${WORDS}\n3. Wrote B"`],
  ["a callout", `Done.\n\n> [!NOTE]\n> ${WORDS}`],
  ["marks too far apart", `The title is "Parser. ${WORDS}${"x".repeat(2_000)}".`],
];

describe("the words inside a quote are not the agent's", () => {
  it.each(QUOTED)("%s", (_kind, text) => {
    expect(namedNextStep(text)).toBeNull();
    expect(narrationPromisesFollowup(text)).toBe(false);
    expect(deadEndClose(text)).toBeNull();
  });
  it.each(NOT_QUOTED)("still read: %s", (_kind, text) => {
    expect(namedNextStep(text)).toMatch(/^I will check it myself/);
    expect(narrationPromisesFollowup(text)).toBe(true);
    expect(deadEndClose(text)).toContain("I haven't built it");
  });
});

it("a promise beside a quote is found, and quoted back as written", () => {
  expect(namedNextStep('You said "run nothing. I will test". Next I\'ll check "a.log" for errors. Then stop.')).toBe('Next I\'ll check "a.log" for errors.');
  expect(deadEndClose('You asked for "the export. All of it". I haven\'t built "Export" yet.')).toBe('I haven\'t built "Export" yet.');
});

it("keeps every place where it was, and is quick on a long run of marks", () => {
  for (const [, text] of [...QUOTED, ...NOT_QUOTED]) expect(outsideQuotes(text)).toHaveLength(text.length);
  const started = performance.now();
  for (const mark of ['"', ' "', "“", "„a", "«", "»", "「", ' "a\n']) outsideQuotes(mark.repeat(20_000));
  // One quotation of 21 million characters used to overflow the stack.
  const long = `"${"ab ".repeat(7_000_000)}a"`;
  expect(outsideQuotes(long) === long).toBe(true);
  expect(performance.now() - started).toBeLessThan(5_000);
});
