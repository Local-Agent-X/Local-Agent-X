import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import ExcelJSDefault from "exceljs";
import { spreadsheetTools } from "./spreadsheet-tools.js";
import {
  MAX_COL_WIDTH, MAX_RANGE_CELLS, MAX_ROWS_UNRANGED, MAX_WORKBOOK_BYTES,
  clampRange, parseRange, rowsToTable,
} from "./spreadsheet-format.js";

// Same CJS/ESM interop the tool itself uses.
const ExcelJS = (ExcelJSDefault as unknown as { default: typeof ExcelJSDefault }).default ?? ExcelJSDefault;
const tool = spreadsheetTools[0];
const dir = mkdtempSync(join(tmpdir(), "spreadsheet-tool-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function writeSheet(name: string, rows: unknown[][]): Promise<string> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Sheet1");
  for (const r of rows) ws.addRow(r);
  const fp = join(dir, name);
  await wb.xlsx.writeFile(fp);
  return fp;
}

/** A file whose stat size is over the cap without writing the bytes (sparse
 *  on APFS/ext4). Its content is all zeros, so if the tool ever tried to LOAD
 *  it exceljs would fail with a zip error — the exact cap message proves the
 *  refusal happened before any load. */
function sparseFile(name: string, bytes: number): string {
  const fp = join(dir, name);
  writeFileSync(fp, "");
  truncateSync(fp, bytes);
  return fp;
}

const BIG = 1500;
const HUGE_BYTES = 50 * 1024 * 1024; // fixed, well over the cap whatever the cap is
const CAP_MB = (MAX_WORKBOOK_BYTES / (1024 * 1024)).toFixed(1);
const CAP_MSG = `Workbook is 50.0 MB; the spreadsheet tool loads whole workbooks into memory and caps at ${CAP_MB} MB — convert it to CSV or split it into smaller files`;
let small = "";
let big = "";
let huge = "";

beforeAll(async () => {
  small = await writeSheet("small.xlsx", [["Name", "Qty"], ["Widget", 3], ["Gadget", 12]]);
  big = await writeSheet("big.xlsx", [["Id", "Name"], ...Array.from({ length: BIG }, (_, i) => [i + 1, `row-${i + 1}`])]);
  huge = sparseFile("huge.xlsx", HUGE_BYTES);
});

const PINNED_SMALL = [
  "| Name   | Qty |",
  "| ------ | --- |",
  "| Widget | 3   |",
  "| Gadget | 12  |",
].join("\n");

describe("spreadsheet read — small sheets are byte-identical to before", () => {
  it("un-ranged read pins the exact table and metadata", async () => {
    const r = await tool.execute({ action: "read", file_path: small });
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe(PINNED_SMALL);
    expect(r.metadata).toEqual({ rows: 2, columns: 2 });
  });

  it("ranged read within the ceiling is unchanged and carries no note", async () => {
    const r = await tool.execute({ action: "read", file_path: small, range: "A1:B2" });
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe(["| Name   | Qty |", "| ------ | --- |", "| Widget | 3   |"].join("\n"));
    expect(r.metadata).toEqual({ rows: 1, columns: 2 });
  });
});

describe("spreadsheet read — row cap", () => {
  it(`un-ranged read of ${BIG} rows materializes ${MAX_ROWS_UNRANGED} and says so`, async () => {
    const r = await tool.execute({ action: "read", file_path: big });
    expect(r.isError).toBeFalsy();
    const [table, note] = r.content.split("\n\n");
    const lines = table.split("\n");
    expect(lines).toHaveLength(MAX_ROWS_UNRANGED + 2);
    // Widths are computed over the MATERIALIZED rows only (Id pads to 3, not 4).
    expect(lines[2]).toBe("| 1   | row-1   |");
    expect(lines.at(-1)).toBe(`| ${MAX_ROWS_UNRANGED} | row-${MAX_ROWS_UNRANGED} |`);
    expect(note).toBe(`(showing first ${MAX_ROWS_UNRANGED} of ${BIG} rows; pass a range to read more)`);
    expect(r.metadata).toEqual({ rows: MAX_ROWS_UNRANGED, columns: 2, totalRows: BIG, truncated: true });
  });

  it("ranged read honors the hard cell ceiling and reports the clamp", async () => {
    const r = await tool.execute({ action: "read", file_path: big, range: "A1:B10000" });
    expect(r.isError).toBeFalsy();
    const maxRows = Math.floor(MAX_RANGE_CELLS / 2); // rows incl. header
    expect(r.metadata).toEqual({ rows: maxRows - 1, columns: 2, truncated: true });
    expect(r.content).toContain(`(range A1:B10000 clamped to A1:B${maxRows} — hard ceiling is ${MAX_RANGE_CELLS} cells`);
  });
});

describe("spreadsheet — workbook size cap", () => {
  it("refuses an over-cap workbook before loading it (read / query / edit)", async () => {
    const calls = [
      { action: "read" },
      { action: "query", column: "Id", operator: "equals", value: "1" },
      { action: "edit", cell: "A1", value: "x" },
    ];
    for (const args of calls) {
      const r = await tool.execute({ ...args, file_path: huge });
      expect(r.isError).toBe(true);
      expect(r.content).toBe(CAP_MSG);
    }
  });

  it("write refuses to merge into an over-cap workbook and leaves it untouched", async () => {
    const before = statSync(huge).size;
    const r = await tool.execute({ action: "write", file_path: huge, data: JSON.stringify([{ a: 1 }]) });
    expect(r.isError).toBe(true);
    expect(r.content).toBe(CAP_MSG);
    expect(statSync(huge).size).toBe(before);
  });
});

describe("spreadsheet write — entity decode + NFC at the cleanText seam", () => {
  it("a cell with entities and a combining accent reads back decoded and composed", async () => {
    const fp = join(dir, "entities.xlsx");
    const w = await tool.execute({
      action: "write",
      file_path: fp,
      data: JSON.stringify([{ Item: "Fish &amp; Chips&#8482; cafe\u0301" }]),
    });
    expect(w.isError).toBeFalsy();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(fp);
    const cell = String(wb.getWorksheet("Sheet1")?.getCell("A2").value);
    // Entities decoded exactly once, combining accent composed to NFC.
    expect(cell).toBe("Fish & Chips\u2122 caf\u00E9");
    expect(cell).not.toContain("\u0301");
  });
});

describe("spreadsheet write — the rest of an existing workbook is kept", () => {
  const INCOME = [["Source", "Amount"], ["Salary", 5200], ["Interest", 12.5]];
  const EXPENSES = [["Item", "Amount"], ["Rent", 1800], ["Food", 640.25], ["Power", 95]];

  beforeAll(() => {
    // Every write below lands in this folder: it must be the temp one.
    const fromTemp = relative(tmpdir(), dir);
    expect(fromTemp).toMatch(/^spreadsheet-tool-/);
  });

  async function budgetWorkbook(name: string): Promise<string> {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet("Income").addRows(INCOME);
    wb.addWorksheet("Expenses").addRows(EXPENSES);
    const fp = join(dir, name);
    await wb.xlsx.writeFile(fp);
    return fp;
  }

  async function openFromDisk(fp: string) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(fp);
    return wb;
  }

  /** Every sheet by name with its rows of cell values, read with exceljs and not the tool. */
  async function sheetsOnDisk(fp: string): Promise<Record<string, unknown[][]>> {
    const wb = await openFromDisk(fp);
    return Object.fromEntries(wb.worksheets.map((ws) => {
      const rows: unknown[][] = [];
      ws.eachRow({ includeEmpty: true }, (row) => { rows.push((row.values as unknown[]).slice(1)); });
      return [ws.name, rows];
    }));
  }

  it("adding a sheet leaves every other sheet with its original values", async () => {
    const fp = await budgetWorkbook("budget-add.xlsx");
    const r = await tool.execute({
      action: "write", file_path: fp, sheet: "Summary",
      data: JSON.stringify([{ Line: "Left over", Total: 2677.25 }]),
    });
    expect(r.isError, r.content).toBeFalsy();
    // toEqual ignores key order: where a sheet sits among the tabs is not documented.
    expect(await sheetsOnDisk(fp)).toEqual({
      Income: INCOME,
      Expenses: EXPENSES,
      Summary: [["Line", "Total"], ["Left over", 2677.25]],
    });
  });

  it("writing to a sheet that exists replaces that sheet's rows and no other sheet", async () => {
    const fp = await budgetWorkbook("budget-replace.xlsx");
    const r = await tool.execute({
      action: "write", file_path: fp, sheet: "Expenses",
      data: JSON.stringify([{ Item: "Mortgage", Amount: 2100 }]),
    });
    expect(r.isError, r.content).toBeFalsy();
    expect(await sheetsOnDisk(fp)).toEqual({
      Income: INCOME,
      Expenses: [["Item", "Amount"], ["Mortgage", 2100]],
    });
  });

  it("a kept sheet keeps its formulas, number format, column width and frozen header", async () => {
    const wb = new ExcelJS.Workbook();
    const income = wb.addWorksheet("Income", { views: [{ state: "frozen", ySplit: 1 }] });
    income.addRows(INCOME);
    income.getCell("B4").value = { formula: "SUM(B2:B3)", result: 5212.5 };
    income.getCell("B2").numFmt = "$#,##0.00";
    income.getColumn(1).width = 33;
    const fp = join(dir, "budget-formatted.xlsx");
    await wb.xlsx.writeFile(fp);

    const r = await tool.execute({ action: "write", file_path: fp, sheet: "Summary", data: JSON.stringify([{ a: 1 }]) });
    expect(r.isError, r.content).toBeFalsy();
    const kept = (await openFromDisk(fp)).getWorksheet("Income");
    expect(kept?.getCell("A2").value).toBe("Salary");
    expect(kept?.getCell("B2").value).toBe(5200);
    expect(kept?.getCell("B3").value).toBe(12.5);
    expect(kept?.getCell("B4").value).toEqual({ formula: "SUM(B2:B3)", result: 5212.5 });
    expect(kept?.getCell("B2").numFmt).toBe("$#,##0.00");
    expect(kept?.getColumn(1).width).toBe(33);
    expect(kept?.views[0]).toMatchObject({ state: "frozen", ySplit: 1 });
  });

  it("a path with no file yet becomes a workbook holding only the written sheet", async () => {
    const fp = join(dir, "budget-new.xlsx");
    expect(existsSync(fp)).toBe(false);
    const r = await tool.execute({ action: "write", file_path: fp, sheet: "Summary", data: JSON.stringify([{ Line: "Total", Amount: 7 }]) });
    expect(r.isError, r.content).toBeFalsy();
    expect(await sheetsOnDisk(fp)).toEqual({ Summary: [["Line", "Amount"], ["Total", 7]] });
  });

  it("a .csv target is overwritten whole", async () => {
    const fp = join(dir, "budget.csv");
    writeFileSync(fp, "Item,Amount\nRent,1800\nFood,640.25\n");
    const r = await tool.execute({ action: "write", file_path: fp, data: JSON.stringify([{ Name: "Alice", Score: 95 }]) });
    expect(r.isError, r.content).toBeFalsy();
    expect(readFileSync(fp, "utf8").trim().split(/\r?\n/)).toEqual(["Name,Score", "Alice,95"]);
  });
});

describe("spreadsheet edit — string values route through the same cleanText seam", () => {
  async function readBack(fp: string, ref: string): Promise<unknown> {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(fp);
    return wb.getWorksheet("Sheet1")?.getCell(ref).value;
  }

  it("an edited cell with entities and a combining accent reads back decoded and composed", async () => {
    const fp = await writeSheet("edit-entities.xlsx", [["Item"], ["old"]]);
    const r = await tool.execute({ action: "edit", file_path: fp, cell: "A2", value: "Fish &amp; Chips&#8482; cafe\u0301" });
    expect(r.isError).toBeFalsy();
    const cell = String(await readBack(fp, "A2"));
    // Entities decoded exactly once, combining accent composed to NFC — same seam as write.
    expect(cell).toBe("Fish & Chips\u2122 caf\u00E9");
    expect(cell).not.toContain("\u0301");
  });

  it("formula: true stays byte-preserved even when it looks entity-encoded", async () => {
    const fp = await writeSheet("edit-formula.xlsx", [["A"], [1]]);
    const formula = 'CONCATENATE("&amp;","&#8482;","cafe\u0301")';
    const r = await tool.execute({ action: "edit", file_path: fp, cell: "B1", value: formula, formula: true });
    expect(r.isError).toBeFalsy();
    const v = await readBack(fp, "B1") as { formula?: string };
    expect(v.formula).toBe(formula);
  });

  it('numeric string "02134" keeps the existing edit coercion (becomes the number 2134)', async () => {
    const fp = await writeSheet("edit-zip.xlsx", [["Zip"], ["x"]]);
    const r = await tool.execute({ action: "edit", file_path: fp, cell: "A2", value: "02134" });
    expect(r.isError).toBeFalsy();
    expect(await readBack(fp, "A2")).toBe(2134);
  });

  it("a plain number value lands untouched", async () => {
    const fp = await writeSheet("edit-number.xlsx", [["N"], ["x"]]);
    const r = await tool.execute({ action: "edit", file_path: fp, cell: "A2", value: 42 });
    expect(r.isError).toBeFalsy();
    expect(await readBack(fp, "A2")).toBe(42);
  });
});

describe("spreadsheet — a .csv target is written back as CSV, never as the xlsx container", () => {
  const ZIP_MAGIC = "PK";
  it("edit of a .csv cell leaves a CSV text file that reads back", async () => {
    const fp = join(dir, "edit.csv");
    writeFileSync(fp, "Name,Qty\nWidget,3\nGadget,12\n");
    const r = await tool.execute({ action: "edit", file_path: fp, cell: "B2", value: "7" });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("CSV holds values only");
    const text = readFileSync(fp, "utf8");
    expect(text.startsWith(ZIP_MAGIC)).toBe(false);
    expect(text).toContain("Widget,7");
    expect(text).toContain("Gadget,12");
    const back = await tool.execute({ action: "read", file_path: fp });
    expect(back.content).toContain("| Widget | 7");
  });

  it("write to a .csv target produces CSV text; an .xlsx target still produces the container", async () => {
    const csv = join(dir, "write.csv");
    const r = await tool.execute({ action: "write", file_path: csv, data: JSON.stringify([{ a: 1, b: "x" }]) });
    expect(r.isError).toBeFalsy();
    const text = readFileSync(csv, "utf8");
    expect(text.startsWith(ZIP_MAGIC)).toBe(false);
    expect(text).toContain("a,b");
    expect(text).toContain("1,x");

    const xlsx = join(dir, "write.xlsx");
    await tool.execute({ action: "write", file_path: xlsx, data: JSON.stringify([{ a: 1 }]) });
    expect(readFileSync(xlsx).subarray(0, 2).toString()).toBe(ZIP_MAGIC);
  });
});

describe("spreadsheet query — streamed scan, capped materialization", () => {
  it(`keeps the first ${MAX_ROWS_UNRANGED} matches, counts all of them, and notes the cap`, async () => {
    const r = await tool.execute({ action: "query", file_path: big, column: "Name", operator: "contains", value: "row-" });
    expect(r.isError).toBeFalsy();
    const [table, note] = r.content.split("\n\n");
    expect(table.split("\n")).toHaveLength(MAX_ROWS_UNRANGED + 2);
    expect(note).toBe(`(showing first ${MAX_ROWS_UNRANGED} of ${BIG} matching rows; narrow the filter to see the rest)`);
    expect(r.metadata).toEqual({ matchedRows: BIG, shownRows: MAX_ROWS_UNRANGED, truncated: true });
  });

  it("still finds a match past the cap — the scan is not truncated", async () => {
    const r = await tool.execute({ action: "query", file_path: big, column: "Id", operator: "equals", value: "1400" });
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe(["| Id   | Name     |", "| ---- | -------- |", "| 1400 | row-1400 |"].join("\n"));
    expect(r.metadata).toEqual({ matchedRows: 1 });
  });

  it("unknown column keeps the same error text", async () => {
    const r = await tool.execute({ action: "query", file_path: big, column: "Nope", operator: "equals", value: "1" });
    expect(r.isError).toBe(true);
    expect(r.content).toBe('Column "Nope" not found. Available: Id, Name');
  });
});

describe("rowsToTable — bounded padding, no spread", () => {
  it("does not throw RangeError on 200k rows (the old Math.max(...spread) did past ~100k)", () => {
    const rows = Array.from({ length: 200_000 }, (_, i) => [String(i), "x"]);
    let out = "";
    expect(() => { out = rowsToTable(["n", "v"], rows); }).not.toThrow();
    expect(out.split("\n")).toHaveLength(200_002);
  });

  it(`caps padding at ${MAX_COL_WIDTH} chars but never truncates the long cell`, () => {
    const long = "x".repeat(MAX_COL_WIDTH * 3);
    const lines = rowsToTable(["h"], [[long], ["y"]]).split("\n");
    expect(lines[1]).toBe(`| ${"-".repeat(MAX_COL_WIDTH)} |`);
    expect(lines[2]).toBe(`| ${long} |`);
    expect(lines[3]).toBe(`| y${" ".repeat(MAX_COL_WIDTH - 1)} |`);
  });
});

describe("clampRange", () => {
  it("passes a range within the ceiling through untouched", () => {
    const req = parseRange("A1:D10");
    expect(clampRange(req)).toEqual({ range: req, note: "" });
  });

  it("cuts rows, keeps columns", () => {
    const { range, note } = clampRange(parseRange("A1:E9999"));
    expect(range).toEqual({ c1: 1, r1: 1, c2: 5, r2: MAX_RANGE_CELLS / 5 });
    expect(note).toContain(`clamped to A1:E${MAX_RANGE_CELLS / 5}`);
  });

  it("refuses a range wider than the ceiling", () => {
    expect(() => clampRange({ r1: 1, c1: 1, r2: 1, c2: MAX_RANGE_CELLS + 1 })).toThrow(/spans 5001 columns/);
  });

  it("leaves an inverted range alone (it reads nothing, as before)", () => {
    const req = parseRange("D5:A1");
    expect(clampRange(req)).toEqual({ range: req, note: "" });
  });
});
