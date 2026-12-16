/**
 * The judge's browser storage: what a scenario says the app has saved before
 * it loads, and what it holds after each step.
 *
 * A scenario that starts from saved data the app's screens cannot make ("the
 * localStorage key holds the text {not valid json") was set up as nothing at
 * all: the judge could only click and type, the bad data was never there, and
 * a chunk whose app showed the notice in its own tests failed four rounds
 * while its builder added a storage poller to please the judge (habit
 * tracker, 2026-12-15). The setup now writes the key and reloads, so the app
 * loads with it, as a person would with developer tools. A step that "looks
 * at localStorage" reads it the same way.
 */
import type { Page } from "playwright";
import type { StepExecution } from "./types.js";

/** The assert-text selector that checks browser storage, not the page. */
export const STORAGE_SELECTOR = "storage";

/** How much of the storage the planner and the judge read. */
const STORAGE_CHARS = 1000;

/** Write one localStorage key, then reload so the app loads with it. */
export async function seedStorage(page: Page, key: string | null | undefined, value: string | null | undefined): Promise<StepExecution> {
  if (!key || typeof value !== "string") return { outcome: "set-storage needs the key and the exact text it holds", status: "fail", driverError: "set-storage without a key or value" };
  await page.evaluate(([k, v]) => localStorage.setItem(k, v), [key, value] as const);
  await page.reload({ waitUntil: "domcontentloaded" });
  return { outcome: `set localStorage "${key}" to a value of length ${value.length}, then reloaded the page`, status: "ok" };
}

/** localStorage as one line ("key = value | …"), cut to STORAGE_CHARS; "" when empty or unreadable. */
export async function readStorage(page: Pick<Page, "evaluate">): Promise<string> {
  // A page with no storage of its own (a data: URL) throws; so does a stand-in page with no evaluate.
  const pairs = await Promise.resolve().then(() => page.evaluate(() => Object.keys(localStorage).sort().map((k) => [k, localStorage.getItem(k) ?? ""] as const))).catch(() => []);
  const line = pairs.map(([k, v]) => `${k} = ${v}`).join(" | ");
  return line.length > STORAGE_CHARS ? `${line.slice(0, STORAGE_CHARS)}…` : line;
}

/** A storage check: the text is in some key's value (or a key's name). */
export async function assertInStorage(page: Pick<Page, "evaluate">, text: string): Promise<StepExecution> {
  const pairs = await Promise.resolve().then(() => page.evaluate(() => Object.keys(localStorage).map((k) => `${k} = ${localStorage.getItem(k) ?? ""}`))).catch(() => []);
  return pairs.some((p) => p.includes(text))
    ? { outcome: `asserted "${text.slice(0, 60)}" in browser storage`, status: "ok" }
    : { outcome: `assertion failed: "${text.slice(0, 60)}" not in browser storage`, status: "fail" };
}
