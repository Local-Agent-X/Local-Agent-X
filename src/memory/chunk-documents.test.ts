/** Where a memory file is cut: headings, code fences and lines too long for a piece. */
import { describe, expect, it } from "vitest";
import { chunkMemoryFile, headingRows, longLineParts } from "./chunk-documents.js";

const MAX = 1600;
const cut = (text: string) => chunkMemoryFile("personality", "memory/note.md", text, { maxChunkChars: MAX, overlapChars: 320 });
const words = (n: number, w = "word") => Array.from({ length: n }, (_, i) => `${w}${i}`).join(" ");

describe("a piece is never longer than the window", () => {
  it.each([
    ["one line of 5000 characters with spaces", `## H\n${words(700)}\nz`],
    ["one line of 5000 characters without any", `## H\n${"y".repeat(5000)}\nz`],
    ["lines of 700", `## H\n${Array(30).fill("w".repeat(700)).join("\n")}`],
    ["lines of 1599", Array(5).fill("w".repeat(1599)).join("\n")],
    ["a long heading over a long section", `# ${words(60, "title")}\n${Array(40).fill(words(12)).join("\n")}`],
    ["a heading that is itself too long", `# ${"t".repeat(4000)}\n- fact`],
    ["emoji only", `## H\n${"😀".repeat(2500)}`],
  ])("%s", (_name, text) => {
    const pieces = cut(text);
    expect(pieces.length).toBeGreaterThan(1);
    for (const p of pieces) {
      expect(p.text.length).toBeLessThanOrEqual(MAX);
      expect(p.text.isWellFormed()).toBe(true);
    }
    // Nothing is lost: every non-blank character is in some piece, in order.
    const heading = text.split("\n")[0];
    const joined = pieces.map((p, i) => (i > 0 && p.text.startsWith(`${heading}\n`) ? p.text.slice(heading.length) : p.text)).join("");
    expect(joined.replace(/\s+/g, "")).toBe(text.replace(/\s+/g, ""));
    expect(cut(text)).toEqual(pieces);
  });

  it("cuts a long line between words, the same wherever it stands", () => {
    const line = words(700);
    const parts = longLineParts(line);
    expect(parts.join(" ")).toBe(line);
    const under = cut(`## H\n- short\n- another\n${line}`).map((p) => p.text).join("\n");
    for (const part of parts) expect(under).toContain(part);
  });

  it("numbers pieces by the lines they came from", () => {
    const pieces = cut(`## H\n\n${Array.from({ length: 60 }, (_, i) => `- fact ${i} ${"x".repeat(60)}`).join("\n")}`);
    expect(pieces[0].startLine).toBe(1);
    for (let i = 1; i < pieces.length; i++) expect(pieces[i].startLine).toBe(pieces[i - 1].endLine + 1);
    expect(pieces[pieces.length - 1].endLine).toBe(62);
  });
});

describe("a fenced code block is content", () => {
  it.each(["```", "~~~", "````"])("a # line inside %s starts no section", (mark) => {
    const text = `## Setup\n${mark}sh\n# install\nnpm i\n${mark}\n## Next\n- go`;
    expect(cut(text).map((p) => p.text)).toEqual([`## Setup\n${mark}sh\n# install\nnpm i\n${mark}`, "## Next\n- go"]);
  });

  it("closes only on its own mark, at least as long", () => {
    expect(headingRows(["````", "# a", "```", "# b", "~~~", "# c", "````", "# d"])).toEqual([false, false, false, false, false, false, false, true]);
  });

  it("a fence that never closes hides no heading", () => {
    expect(cut("## A\n```js\n- x\n## B\n- y").map((p) => p.text)).toEqual(["## A\n```js\n- x", "## B\n- y"]);
  });
});
