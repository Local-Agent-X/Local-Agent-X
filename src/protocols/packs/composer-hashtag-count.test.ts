import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createCoreProtocolTools } from "../index.js";
import { buildComposerToolContent, formatComposerText } from "./composer-text.js";

const captionTool = createCoreProtocolTools().find((t) => t.name === "protocol_format_caption")!;
const captionOutput = async (caption: string): Promise<string> => String((await captionTool.execute({ caption })).content);
const composerOutput = (text: string): string => buildComposerToolContent("instagram", text)!;

/** The number both outputs print after the text; a caption may hold the same words, so the last one. */
const printedCount = (output: string): number => Number([...output.matchAll(/^Characters: \d+\/2200 \| Hashtags: (\d+)/gm)].at(-1)![1]);

/** The count of one text, which both tools have to agree on. */
async function hashtagsIn(text: string): Promise<number> {
  const count = printedCount(await captionOutput(text));
  expect(printedCount(composerOutput(text))).toBe(count);
  return count;
}

/** The count as it was when only ASCII tags were read. Frozen: do not update. */
const asciiCount = (text: string): number => (formatComposerText(text).match(/#\w+/g) ?? []).length;

const tags = (word: string, count: number): string => Array.from({ length: count }, (_, i) => `#${word}${i}`).join(" ");

const SCRIPTS = [
  ["Cyrillic", "лето"],
  ["Korean", "여름"],
  ["Arabic", "صيف"],
  ["Hindi", "गर्मी"],
  ["Chinese", "夏天"],
] as const;

describe("hashtags in every script are counted", () => {
  it.each(SCRIPTS)("35 %s tags are 35, over Instagram's 30", async (_script, word) => {
    const output = await captionOutput(tags(word, 35));
    expect(output).toContain("Hashtags: 35/30");
    expect(output).toContain("⚠️ 35 hashtags (Instagram limit: 30)");
    expect(output).not.toContain("✅ Within limits");
    expect(composerOutput(tags(word, 35))).toContain("| Hashtags: 35\n");
  });

  it.each(SCRIPTS)("30 %s tags are within the limit", async (_script, word) => {
    const output = await captionOutput(tags(word, 30));
    expect(output).toContain("Hashtags: 30/30");
    expect(output).toContain("✅ Within limits");
  });

  it.each([
    ["one word", "#тег", 1],
    ["a letter outside the basic plane", "#𠮷野家", 1],
    ["digits of another script", "#२०२६", 1],
    ["the fullwidth sign", "＃夏天 ＃summer", 2],
    ["tags with no space between them", "#夏天#海边", 2],
  ])("%s", async (_what, text, count) => {
    expect(await hashtagsIn(text)).toBe(count);
  });
});

describe("what was counted before still is, once", () => {
  it.each([
    ["ASCII first, then another script", "#a漢b", 1],
    ["an accent inside the tag", "#café #cafe\u0301", 2],
    ["an emoji after the tag", "#summer🔥", 1],
  ])("%s", async (_what, text, count) => {
    expect(await hashtagsIn(text)).toBe(count);
  });

  const asciiPiece = fc.oneof(
    fc.constantFrom("a#b", "##tag", "#1", "#_", "#tag-with-dash", "#tag.", "https://x.y/p#section", "C#", "#", "# tag", "#", " ", "\n", "\r\n\r\n\r\n"),
    fc.string({ unit: "binary-ascii", maxLength: 8 }),
  );
  const anyPiece = fc.oneof(
    asciiPiece,
    fc.constantFrom("#тег", "#a漢b", "＃", "#️⃣", "#🔥", "é", "\u0301", "\uFE0F", "漢", "한", "ب", "म"),
    fc.string({ unit: "grapheme", maxLength: 8 }),
  );
  const joined = (piece: fc.Arbitrary<string>) => fc.array(piece, { maxLength: 12 }).map((pieces) => pieces.join(""));

  it("an ASCII caption's count is unchanged", async () => {
    await fc.assert(fc.asyncProperty(joined(asciiPiece), async (text) => {
      expect(await hashtagsIn(text)).toBe(asciiCount(text));
    }), { numRuns: 1000 });
  });

  it("any other caption's count only rises, and never past one for each sign", async () => {
    await fc.assert(fc.asyncProperty(joined(anyPiece), async (text) => {
      const count = await hashtagsIn(text);
      expect(count).toBeGreaterThanOrEqual(asciiCount(text));
      expect(count).toBeLessThanOrEqual((text.match(/[#＃]/g) ?? []).length);
    }), { numRuns: 1000 });
  });
});

describe("what is not a hashtag", () => {
  it.each([
    ["the keycap emoji", "#\uFE0F\u20E3"],
    ["the keycap emoji without its variation selector", "#\u20E3"],
    ["the keycap emoji with a word against it", "#\uFE0F\u20E3тег"],
    ["a sign with only an emoji", "#🔥 #❤️"],
    ["a heading", "# Заголовок"],
    ["a sign before punctuation of another script", "#。 #、"],
    ["a sign alone", "# ＃"],
  ])("%s", async (_what, text) => {
    expect(await hashtagsIn(text)).toBe(0);
  });
});
