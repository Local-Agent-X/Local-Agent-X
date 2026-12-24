// @vitest-environment happy-dom
//
// A table row with an empty cell put its later values under the wrong headings:
// md() dropped every blank cell of a row, not only the edges its outer pipes
// make, so `| Rent | | 900 |` drew 900 under the second column.
import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
let md: (s: string) => string;

beforeAll(() => {
  const escSrc = readFileSync(join(here, "../public/js/shared-escape.js"), "utf8");
  const mdSrc = readFileSync(join(here, "../public/js/shared-md.js"), "utf8");
  // shared-md.js asks the server for the agent origin at load; no answer here.
  md = new Function("fetch", `const AUTH_TOKEN = "";\n${escSrc}\n${mdSrc}\nreturn md;`)(() => new Promise(() => {})) as (s: string) => string;
});

const HEAD = "| Item | Note | Cost |\n|---|---|---|\n";

function draw(source: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = md(source);
  return root;
}
const texts = (root: HTMLElement, selector: string): string[] =>
  [...root.querySelectorAll(selector)].map((cell) => cell.textContent ?? "");
const bodyRows = (source: string): string[][] =>
  [...draw(source).querySelectorAll("tbody tr")].map((tr) => texts(tr as HTMLElement, "td"));

describe("md() keeps a table's values under their own headings", () => {
  it.each([
    ["an empty middle cell", "| Rent | | 900 |", ["Rent", "", "900"]],
    ["an empty first cell", "| | monthly | 900 |", ["", "monthly", "900"]],
    ["an empty last cell", "| Rent | monthly | |", ["Rent", "monthly", ""]],
    ["empty cells with no space in them", "|Rent||900|", ["Rent", "", "900"]],
    ["a row of empty cells", "| | | |", ["", "", ""]],
    ["a short row, with only the cells it wrote", "| Rent | |", ["Rent", ""]],
    ["a long row, cut to the header's width", "| Rent | monthly | 900 | extra | more |", ["Rent", "monthly", "900"]],
    ["an escaped pipe, as a literal one", "| a \\| b | | 900 |", ["a | b", "", "900"]],
    ["an escaped pipe that ends the row", "| Rent | | 900 \\|", ["Rent", "", "900 |"]],
    ["a pipe inside inline code, which is not a cell edge", "| `a|b` | | 900 |", ["a|b", "", "900"]],
  ])("%s", (_name, row, cells) => {
    expect(bodyRows(HEAD + row)).toEqual([cells]);
  });

  it("an empty heading keeps its column", () => {
    const root = draw("| | Basic | Pro |\n|---|---|---|\n| Price | 5 | 9 |");
    expect(texts(root, "th")).toEqual(["", "Basic", "Pro"]);
    expect(texts(root, "td")).toEqual(["Price", "5", "9"]);
  });

  it("an escaped pipe in a heading does not add a column", () => {
    const root = draw("| A \\| B | C |\n|---|---|\n| 1 | 2 |");
    expect(texts(root, "th")).toEqual(["A | B", "C"]);
    expect(texts(root, "td")).toEqual(["1", "2"]);
  });

  it("the rows after one with an empty cell are unaffected", () => {
    expect(bodyRows(HEAD + "| Rent | | 900 |\n| Power | est. | 80 |\n\nafter")).toEqual([
      ["Rent", "", "900"],
      ["Power", "est.", "80"],
    ]);
  });

  it("markup beside an empty cell is escaped, never an element", () => {
    const root = draw(HEAD + "| <img src=x onerror=alert(1)> | | <b>x</b> |");
    expect(root.querySelector("img, b")).toBeNull();
    expect(texts(root, "td")).toEqual(["<img src=x onerror=alert(1)>", "", "<b>x</b>"]);
  });
});

// The page may not outgrow the text: a wide header over many short rows once
// drew columns times rows, and a 12 KB reply threw "Invalid string length".
// The dearest character is a pipe in a header, an empty heading of its own:
// 105 characters of markup. 110 per character, and 300 for the table itself.
describe("md() draws a table no larger than its text allows", () => {
  const wide = (k: number) => "|".repeat(k + 1) + "\n|-|\n";
  const bound = (source: string) => 110 * source.length + 300;

  it.each([100, 400, 2500, 4000])("%i headings over as many one-cell rows", (k) => {
    const source = wide(k) + "|a|\n".repeat(k);
    const html = md(source);
    expect(html.length).toBeLessThanOrEqual(bound(source));
    expect(html.split("<th ").length - 1).toBe(k);
    expect(html.split("<td ").length - 1).toBe(k);
  });

  it.each([
    ["only headings", wide(4000) + "|a|"],
    ["one long row under one heading", "|a|\n|-|\n" + "|".repeat(4000)],
    ["rows of empty cells", wide(50) + ("|".repeat(51) + "\n").repeat(100)],
    ["many small tables", "|||\n|-|\n|||\n\n".repeat(300)],
  ])("%s", (_name, source) => {
    const html = md(source);
    expect(html).toContain("<table");
    expect(html.length).toBeLessThanOrEqual(bound(source));
  });
});

// Every expected string here is what md() drew before empty cells were kept.
describe("md() draws every other table as it did", () => {
  const th = (html: string) => `<th style="padding:6px 10px;border-bottom:2px solid var(--border);text-align:left;font-size:.78rem">${html}</th>`;
  const td = (html: string) => `<td style="padding:5px 10px;border-bottom:1px solid var(--border);font-size:.78rem">${html}</td>`;
  const table = (heads: string[], rows: string[][]) =>
    `<p></p><table style="border-collapse:collapse;margin:8px 0;width:100%;font-family:var(--mono)"><thead><tr>${heads.map(th).join("")}</tr></thead>` +
    `<tbody>${rows.map((r) => `<tr>${r.map(td).join("")}</tr>`).join("")}</tbody></table>`;

  it("a table with no empty cells", () => {
    expect(md(HEAD + "| Rent | monthly | 900 |\n| Power | est. | 80 |")).toBe(
      table(["Item", "Note", "Cost"], [["Rent", "monthly", "900"], ["Power", "est.", "80"]]));
  });

  it("an alignment row makes a table, and is not drawn", () => {
    expect(md("| A | B | C |\n|:--|:-:|--:|\n| 1 | 2 | 3 |")).toBe(table(["A", "B", "C"], [["1", "2", "3"]]));
  });

  it("hostile markup, bold and a link inside cells", () => {
    expect(md("| A | B | C |\n|---|---|---|\n| <img src=x onerror=alert(1)> | **bold** | [site](https://example.com/a) |")).toBe(
      table(["A", "B", "C"], [[
        "&lt;img src=x onerror=alert(1)&gt;",
        "<strong>bold</strong>",
        '<a href="https://example.com/a" target="_blank" rel="noopener noreferrer" class="md-link">site</a>',
      ]]));
  });

  it("lines without outer pipes, or without a separator, are not a table", () => {
    expect(md("a | b\n--- | ---\n1 | 2")).toBe("<p>a | b<br>--- | ---<br>1 | 2</p>");
    expect(md("| a | b |\n| 1 | 2 |")).toBe("<p>| a | b |<br>| 1 | 2 |</p>");
  });
});
