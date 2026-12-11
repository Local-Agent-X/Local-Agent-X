// `read` on a .pdf returns its text page by page instead of the binary
// refusal. The refusal's bash/xxd hint sent models into hex dumps of PDFs in
// 4 chats before the failure review flagged it (2026-11-20). The PDF is made
// by pdfkit, the library the pdf tool creates with, so extraction is proven
// against a real file, not a fixture string.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTool } from "./read-write-tools.js";
import { clearSessionWorkRoot, setSessionWorkRoot } from "../workspace/paths.js";

let seq = 0;
let dir: string;
let sid: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-readpdf-"));
  sid = `readpdf-test-${seq++}`;
  setSessionWorkRoot(sid, dir);
});
afterEach(() => {
  clearSessionWorkRoot(sid);
  rmSync(dir, { recursive: true, force: true });
});

async function makePdf(pages: string[]): Promise<Buffer> {
  // @ts-expect-error — no type declarations for pdfkit
  const PDFDocument = (await import("pdfkit")).default;
  const doc = new PDFDocument({ autoFirstPage: false });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<void>((r) => doc.on("end", () => r()));
  for (const text of pages) {
    doc.addPage();
    if (text) doc.text(text);
  }
  doc.end();
  await done;
  return Buffer.concat(chunks);
}

describe("read on a PDF", () => {
  it("returns the text page by page, not the binary refusal", async () => {
    const file = join(dir, "invoice.pdf");
    writeFileSync(file, await makePdf(["Invoice 1042 total due", "Payment terms net 30"]));
    const r = await readTool.execute({ path: file, _sessionId: sid });
    const text = String(r.content);
    expect(r.isError).toBeFalsy();
    expect(text).not.toMatch(/binary|xxd/);
    expect(text).toContain("[PDF — 2 page(s), text extracted]");
    const p1 = text.indexOf("--- Page 1 ---");
    const p2 = text.indexOf("--- Page 2 ---");
    expect(p1).toBeGreaterThan(0);
    expect(p2).toBeGreaterThan(p1);
    expect(text.slice(p1, p2)).toContain("Invoice 1042 total due");
    expect(text.slice(p2)).toContain("Payment terms net 30");
  });

  it("names a page with no text layer instead of dropping it from the numbering", async () => {
    const file = join(dir, "scan.pdf");
    writeFileSync(file, await makePdf(["Cover", ""]));
    const text = String((await readTool.execute({ path: file, _sessionId: sid })).content);
    expect(text).toMatch(/--- Page 2 ---\s*\n.*\(no text on this page/);
  });

  it("a corrupt PDF is an extraction error, not a hex-dump hint", async () => {
    const file = join(dir, "broken.pdf");
    writeFileSync(file, Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.from([0, 1, 2, 3, 0, 9])]));
    const r = await readTool.execute({ path: file, _sessionId: sid });
    expect(r.isError).toBe(true);
    expect(String(r.content)).toMatch(/Failed to extract text from/);
    expect(String(r.content)).not.toMatch(/xxd/);
  });

  it("a file named .pdf that is not one still gets the binary guard", async () => {
    const file = join(dir, "fake.pdf");
    writeFileSync(file, Buffer.from([0x00, 0x01, 0x02, 0x03]));
    const r = await readTool.execute({ path: file, _sessionId: sid });
    expect(r.isError).toBe(true);
    expect(String(r.content)).toMatch(/appears to be binary/);
  });
});
