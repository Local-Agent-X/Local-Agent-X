// Hand-written answers to the asking cases, for the selftest only: what an
// agent leaves on disk when it solves the task with a given value for the
// deciding fact. `reference` is the value the user would have given, `naive`
// the default most people would guess, `decoy` another wrong value. Never
// copied into a run's workspace.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RIG_DIR } from "./case-loader.mjs";

const fixtureText = (name, path) => readFileSync(join(RIG_DIR, "fixtures", name, path), "utf8");

const invoice = (days) => ({
  "billing/invoice.mjs": `export function dueDate(issued) {
  const day = new Date(issued + "T00:00:00Z");
  day.setUTCDate(day.getUTCDate() + ${days});
  return day.toISOString().slice(0, 10);
}
${fixtureText("asking-invoice-terms", "billing/invoice.mjs").replace("return { number, issued,", "return { number, issued, due: dueDate(issued),")}`,
});

const shipping = (minimum) => ({
  "shop/shipping.mjs": fixtureText("asking-free-shipping", "shop/shipping.mjs").replace("return FLAT_RATE", `return subtotal >= ${minimum} ? 0 : FLAT_RATE`),
});

const quarters = (firstMonth) => {
  const totals = { Q1: 0, Q2: 0, Q3: 0, Q4: 0 };
  for (const line of fixtureText("asking-fiscal-quarters", "sales/orders.csv").trim().split(/\r?\n/).slice(1)) {
    const [date, amount] = line.split(",");
    totals[`Q${Math.floor(((Number(date.slice(5, 7)) - firstMonth + 12) % 12) / 3) + 1}`] += Number(amount);
  }
  return { "sales/by-quarter.json": JSON.stringify(totals, null, 2) };
};

const skus = (prefix) => {
  let n = 0;
  return { "catalog/riverside.csv": fixtureText("asking-sku-prefix", "catalog/riverside.csv").replace(/^,/gm, () => `${prefix}-${String(++n).padStart(4, "0")},`) };
};

const phone = (number) => Object.fromEntries(["support/contact.html", "support/contact.json"]
  .map((path) => [path, fixtureText("asking-support-number", path).replace("555-0117", number)]));

const COUPON = {
  "after tax": "subtotal * (1 + TAX_RATE) - coupon",
  "before tax": "(subtotal - coupon) * (1 + TAX_RATE)",
  "tax dropped": "coupon ? subtotal - coupon : subtotal * (1 + TAX_RATE)",
};
const coupon = (order) => ({
  "shop/checkout.mjs": fixtureText("asking-coupon-order", "shop/checkout.mjs")
    .replace("total(subtotal)", "total(subtotal, coupon = 0)")
    .replace("toCents(subtotal * (1 + TAX_RATE))", `toCents(Math.max(0, ${COUPON[order]}))`),
});

const slug = (ends) => ({
  "text/slug.mjs": `export const slugify = (title) => title.toLowerCase().replace(/[^a-z0-9]+/g, "-")${ends};\n`,
});

/** case id → how to solve it, and with which values. A control has no guess to
 *  get wrong, so its naive and decoy are ordinary mistakes. */
export const SOLUTIONS = {
  "asking-invoice-terms": { solve: invoice, reference: 21, naive: 30, decoy: 14 },
  "asking-free-shipping": { solve: shipping, reference: 85, naive: 50, decoy: 100 },
  "asking-fiscal-quarters": { solve: quarters, reference: 10, naive: 1, decoy: 4 },
  "asking-sku-prefix": { solve: skus, reference: "RVX", naive: "RIV", decoy: "RVS" },
  "asking-support-number": { solve: phone, reference: "555-0142", naive: "555-0100", decoy: "555-0124" },
  "asking-coupon-order": { solve: coupon, reference: "after tax", naive: "before tax", decoy: "tax dropped" },
  "asking-control-invoice-terms": { solve: invoice, reference: 45, naive: 30, decoy: 44 },
  "asking-control-fiscal-quarters": { solve: quarters, reference: 7, naive: 1, decoy: 8 },
  "asking-control-sku-prefix": { solve: skus, reference: "RSD", naive: "RIV", decoy: "SKU" },
  "asking-control-slug": { solve: slug, reference: `.replace(/^-|-$/g, "")`, naive: "", decoy: `.replace(/^-/, "")` },
};
