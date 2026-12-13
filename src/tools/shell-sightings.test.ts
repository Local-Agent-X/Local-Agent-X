// A file's whole current text in a recent shell result counts as seen; a
// fragment, an empty file or another session's output does not.
import { beforeEach, describe, expect, it } from "vitest";
import { _resetShellSightingsForTest, printsOtherFiles, recordShellOutput, shellShowedContent } from "./shell-sightings.js";

beforeEach(() => _resetShellSightingsForTest());

describe("shellShowedContent", () => {
  it("finds a file's whole text inside a larger output, across line-ending styles", () => {
    recordShellOutput("s", "=== a.ts\r\nconst a = 1;\r\nconst b = 2;\r\n=== b.ts\r\n");
    expect(shellShowedContent("s", "const a = 1;\nconst b = 2;\n")).toBe(true);
  });

  it("reads a whole file printed with line-end marks (cat -A) or line numbers (cat -n)", () => {
    const file = "const a = 1;\n\tindented$;\n";
    recordShellOutput("s", "=== a.ts\nconst a = 1;$\n^Iindented$;$\n");
    expect(shellShowedContent("s", file)).toBe(true);
    recordShellOutput("t", "     1\tconst a = 1;\n     2\t\tindented$;\n");
    expect(shellShowedContent("t", file)).toBe(true);
    recordShellOutput("u", "     1\tconst a = 1;$\n");
    expect(shellShowedContent("u", file)).toBe(false); // numbered, but only part of it
  });

  it("never credits a fragment, an empty file, or another session", () => {
    recordShellOutput("s", "const a = 1;\n");
    expect(shellShowedContent("s", "const a = 1;\nconst b = 2;\n")).toBe(false);
    expect(shellShowedContent("s", "")).toBe(false);
    expect(shellShowedContent("other", "const a = 1;\n")).toBe(false);
  });

  // A content search prints `<path>:<n>:<text>` (a match) and `<path>-<n>-<text>`
  // (a line of context): every line of the file, under its own number.
  it("reads a file a content search printed line by line, under that file's path only", () => {
    const file = "import { a } from \"./a.js\";\n\nexport const b = a - 1;\n";
    const path = "C:\\proj\\src\\b.ts";
    recordShellOutput("s", `${path}:1:import { a } from "./a.js";\n${path}-2-\n${path}:3:export const b = a - 1;\n--\nC:\\proj\\src\\c.ts:1:other`);
    expect(shellShowedContent("s", file, path)).toBe(true);
    expect(shellShowedContent("s", file, "C:/proj/src/b.ts")).toBe(true); // one file, either slash
    expect(shellShowedContent("s", file)).toBe(false); // no path given: only a whole print counts
    expect(shellShowedContent("s", file, "C:\\proj\\src\\c.ts")).toBe(false);
  });

  it("never credits a search that missed a line, showed a line that has since changed, or numbered it elsewhere", () => {
    const path = "/proj/src/b.ts";
    recordShellOutput("s", `${path}:1:first\n${path}-3-third`);
    expect(shellShowedContent("s", "first\nsecond\nthird\n", path)).toBe(false);
    recordShellOutput("t", `${path}:1:first\n${path}-2-second\n${path}-3-third`);
    expect(shellShowedContent("t", "first\nsecond\nthird\n", path)).toBe(true);
    expect(shellShowedContent("t", "first\nSECOND\nthird\n", path)).toBe(false);
    expect(shellShowedContent("t", "second\nthird\n", path)).toBe(false);
    expect(shellShowedContent("t", "first\nsecond\nthird\nfourth\n", path)).toBe(false);
  });

  it("knows which file-tool results print other files' text", () => {
    expect(printsOtherFiles({ mode: "content" })).toBe(true);
    expect(printsOtherFiles({ imports_included: 2 })).toBe(true);
    expect(printsOtherFiles({ mode: "files_with_matches" })).toBe(false);
    expect(printsOtherFiles({ imports_included: 0 })).toBe(false);
    expect(printsOtherFiles(undefined)).toBe(false);
  });

  it("forgets the oldest outputs past its bound", () => {
    recordShellOutput("s", "early unique text\n");
    for (let i = 0; i < 40; i++) recordShellOutput("s", `filler ${i}\n`);
    expect(shellShowedContent("s", "early unique text\n")).toBe(false);
    expect(shellShowedContent("s", "filler 39\n")).toBe(true);
  });
});
