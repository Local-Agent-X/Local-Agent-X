// What the pdf tool's merge and read actions do with pages: a merge keeps every
// page of every input, in order, and a page selection returns exactly the pages
// asked for, the last one included.
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { PDFDocument } from "pdf-lib";
import { PDFParse } from "pdf-parse";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pdfTools } from "./pdf-tools.js";

const dir = mkdtempSync(join(tmpdir(), "lax-pdf-tools-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const pdf = pdfTools.find((t) => t.name === "pdf")!;
const at = (name: string) => join(dir, name);

/** The page labels in a text, in the order they appear. */
const labelsIn = (text: string): string[] => text.match(/\b[A-Z]-page-\d+\b/g) ?? [];

/** Writes a PDF whose pages read "<letter>-page-1", "<letter>-page-2", ... */
async function writePdf(name: string, letter: string, pageCount: number): Promise<string> {
  const doc = await PDFDocument.create();
  for (let n = 1; n <= pageCount; n++) doc.addPage([300, 300]).drawText(`${letter}-page-${n}`, { x: 40, y: 150 });
  writeFileSync(at(name), await doc.save());
  return at(name);
}

/** The label found on each page of a file, read page by page without the tool. */
async function labelsByPage(file: string): Promise<string[]> {
  const parser = new PDFParse({ data: new Uint8Array(readFileSync(file)) });
  const { pages } = await parser.getText();
  await parser.destroy();
  return pages.map((page) => labelsIn(page.text).join("+"));
}

const pageCountOf = async (file: string) => (await PDFDocument.load(readFileSync(file))).getPageCount();

it("works only in a folder under the OS temp folder", () => {
  const fromTemp = relative(realpathSync(tmpdir()), realpathSync(dir));
  expect(fromTemp).not.toBe("");
  expect(fromTemp.startsWith("..") || isAbsolute(fromTemp)).toBe(false);
});

describe("pdf merge", () => {
  let a: string, b: string, c: string;
  beforeAll(async () => {
    a = await writePdf("a.pdf", "A", 3);
    b = await writePdf("b.pdf", "B", 1);
    c = await writePdf("c.pdf", "C", 2);
  });

  const merge = (files: string[], output: string) =>
    pdf.execute({ action: "merge", files: JSON.stringify(files), output_path: output });

  it("keeps every page of every input, in order, and leaves the inputs as they were", async () => {
    const before = [a, b, c].map((file) => readFileSync(file));
    const out = at("merged.pdf");

    const result = await merge([a, b, c], out);

    expect(result.isError, String(result.content)).toBeFalsy();
    expect(await pageCountOf(out)).toBe(6);
    expect(await labelsByPage(out)).toEqual(["A-page-1", "A-page-2", "A-page-3", "B-page-1", "C-page-1", "C-page-2"]);
    [a, b, c].forEach((file, i) => expect(readFileSync(file).equals(before[i]!), file).toBe(true));
    // The result counts files and bytes; it makes no claim about pages.
    expect(result.content).toBe(`Merged 3 PDFs into ${out} (${readFileSync(out).length} bytes)`);
  });

  it("follows the order the files are given in", async () => {
    const out = at("reordered.pdf");
    const result = await merge([c, a], out);
    expect(result.isError, String(result.content)).toBeFalsy();
    expect(await labelsByPage(out)).toEqual(["C-page-1", "C-page-2", "A-page-1", "A-page-2", "A-page-3"]);
  });

  it("copies a single input whole", async () => {
    const out = at("single.pdf");
    const result = await merge([a], out);
    expect(result.isError, String(result.content)).toBeFalsy();
    expect(await pageCountOf(out)).toBe(3);
    expect(await labelsByPage(out)).toEqual(["A-page-1", "A-page-2", "A-page-3"]);
  });

  it("refuses an empty list and writes nothing", async () => {
    const out = at("from-empty.pdf");
    const result = await merge([], out);
    expect(result.isError).toBe(true);
    expect(result.content).toContain("non-empty");
    expect(existsSync(out)).toBe(false);
  });

  it("fails when one input is missing and writes nothing", async () => {
    const out = at("from-missing.pdf");
    const result = await merge([a, at("not-there.pdf")], out);
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Failed to merge PDFs");
    expect(existsSync(out)).toBe(false);
  });
});

describe("pdf read with a page selection, on a 4-page document", () => {
  let doc: string;
  beforeAll(async () => { doc = await writePdf("four.pdf", "D", 4); });

  it.each([
    ["the last page alone", "4", [4]],
    ["the first page alone", "1", [1]],
    ["a range ending at the last page", "3-4", [3, 4]],
    ["a range running past the last page", "3-9", [3, 4]],
    ["a range starting before the first page", "0-2", [1, 2]],
    ["a mixed spec with spaces and a duplicate", "1, 3-4, 3", [1, 3, 4]],
    ["pages listed out of order", "4,2", [2, 4]],
    ["a page past the end beside a real one", "2,9", [2]],
    ["page zero beside a real one", "0,2", [2]],
    ["a negative page beside a real one", "-1,2", [2]],
    ["a word beside a real page", "abc,2", [2]],
  ])("%s (%j)", async (_label, pages, expected) => {
    const result = await pdf.execute({ action: "read", file_path: doc, pages });
    expect(result.isError, String(result.content)).toBeFalsy();
    expect(labelsIn(String(result.content))).toEqual(expected.map((n) => `D-page-${n}`));
    expect(result.metadata?.pageCount).toBe(4);
  });

  it("returns every page when no selection is given", async () => {
    const result = await pdf.execute({ action: "read", file_path: doc });
    expect(labelsIn(String(result.content))).toEqual(["D-page-1", "D-page-2", "D-page-3", "D-page-4"]);
  });
});
