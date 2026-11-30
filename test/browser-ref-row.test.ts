// @vitest-environment happy-dom
/**
 * A click on a row's icon lands on that row's icon (src/browser/ref-row.ts),
 * against a real DOM: Thrive's product list repeats one "add variant" + with
 * the same data-cy on every row, the snapshot names each by its row, and
 * adding an item re-renders the list. Choosing among the shared-key icons by
 * distance clicked the neighbouring product (2026-11-30).
 */
import { describe, it, expect, beforeEach } from "vitest";
import { resolutionScript } from "../src/browser/in-app-resolve-scripts.js";
import { rowContextInPage, rowMatches, rowOfName } from "../src/browser/ref-row.js";
import type { DurableRef } from "../src/browser/observation.js";

const ROW_HEIGHT = 40;

/** Lay the rows out top to bottom, and make hit-tests and boxes follow the DOM order. */
function render(products: string[]): void {
  document.body.innerHTML = `<table><tbody>${products.map((p) =>
    `<tr><td>PROTEIN SYNTHESIS ${p}</td><td><i data-cy="add_variant" class="fa fa-plus-circle"></i></td></tr>`).join("")}</tbody></table>`;
  const icons = [...document.querySelectorAll("i")];
  for (const [i, icon] of icons.entries()) {
    const box = { x: 300, y: 100 + i * ROW_HEIGHT, left: 300, top: 100 + i * ROW_HEIGHT, width: 16, height: 16, right: 316, bottom: 116 + i * ROW_HEIGHT };
    icon.getBoundingClientRect = () => ({ ...box }) as DOMRect;
  }
  document.elementFromPoint = (_x: number, y: number) => icons.find((icon) => {
    const r = icon.getBoundingClientRect();
    return y >= r.top && y <= r.bottom;
  }) ?? null;
}

function iconRef(product: string, row: number): DurableRef {
  return {
    id: 7, role: "button", name: `add variant (plus circle) · PROTEIN SYNTHESIS ${product}`, tag: "I",
    ids: { testId: "add_variant" }, xpath: `/html/body/table/tbody/tr[${row + 1}]/td[2]/i`,
    rect: { x: 308, y: 108 + row * ROW_HEIGHT, width: 16, height: 16 },
  } as unknown as DurableRef;
}

type Resolved = { found: boolean; via?: string; y?: number; occluded?: string[] };
const resolve = (ref: DurableRef) => new Function(`return ${resolutionScript(ref, "click")}`)() as Resolved;
const rowAt = (y: number) => Math.round((y - 108) / ROW_HEIGHT);

beforeEach(() => { Element.prototype.scrollIntoView = () => {}; });

describe("a row's icon is clicked in its own row", () => {
  it("names the row as the snapshot does", () => {
    render(["STRAWBERRY", "PEACH MANGO"]);
    const strawberry = document.querySelectorAll("i")[0] as unknown as Parameters<typeof rowContextInPage>[0];
    expect(rowContextInPage(strawberry)).toBe("PROTEIN SYNTHESIS STRAWBERRY");
    expect(rowOfName("add variant (plus circle) · PROTEIN SYNTHESIS STRAWBERRY")).toBe("PROTEIN SYNTHESIS STRAWBERRY");
    expect(rowOfName("Save")).toBe("");
    expect(rowMatches("protein  synthesis strawberry", "PROTEIN SYNTHESIS STRAWBERRY")).toBe(true);
    expect(rowMatches("PROTEIN SYNTHESIS PEACH MANGO", "PROTEIN SYNTHESIS STRAWBERRY")).toBe(false);
  });

  it("clicks Strawberry's + after the list moved Peach Mango into its old place", () => {
    // Snapshot: Strawberry in the second row. Then an item was added and the
    // list re-rendered: Peach Mango now sits where Strawberry was.
    const ref = iconRef("STRAWBERRY", 1);
    render(["CHOCOLATE", "PEACH MANGO", "VANILLA", "STRAWBERRY"]);
    const hit = resolve(ref);
    expect(hit).toMatchObject({ found: true, via: "exact" });
    expect(rowAt(hit.y!)).toBe(3);
  });

  it("refuses when the named row is gone, rather than clicking whatever is at the old point", () => {
    const ref = iconRef("STRAWBERRY", 1);
    render(["CHOCOLATE", "PEACH MANGO", "VANILLA"]);
    expect(resolve(ref).found).toBe(false);
  });

  it("still picks the nearest of several in the same row", () => {
    render(["STRAWBERRY", "STRAWBERRY"]);
    const hit = resolve(iconRef("STRAWBERRY", 1));
    expect(rowAt(hit.y!)).toBe(1);
  });
});
