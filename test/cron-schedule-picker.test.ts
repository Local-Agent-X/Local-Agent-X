// @vitest-environment happy-dom
//
// The Missions schedule picker (public/js/cron-schedule-picker.js): the time a
// person sets in the pane they can see is the time the mission is saved with.
// Daily and Weekly each draw their own time input over one shared state.
//
// A classic global script, so — like test/cron-secret-plan-ui.test.ts — its
// source runs in a Function factory with the globals it reaches for passed in.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../public/js/cron-schedule-picker.js"), "utf8");

interface Picker {
  mount(el: HTMLElement, opts: { schedule?: string; tz?: string }): void;
  resolve(el: HTMLElement): Promise<{ ok: boolean; schedule?: string; tz?: string }>;
}

let picker: Picker;
let el: HTMLElement;

beforeEach(() => {
  // The debounced next-run lookup never fires: only the local preview is under test.
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="picker"></div>';
  el = document.getElementById("picker")!;
  new Function("API", "AUTH_TOKEN", "fetch", source)("", "", vi.fn());
  picker = (window as unknown as { SchedulePicker: Picker }).SchedulePicker;
});
afterEach(() => { vi.useRealTimers(); });

const switchTo = (mode: string) => el.querySelector<HTMLElement>(`[data-mode="${mode}"]`)!.click();
const toggleDay = (n: number) => el.querySelector<HTMLElement>(`[data-day="${n}"]`)!.click();
const activeDays = () => [...el.querySelectorAll<HTMLElement>(".sched-day.active")].map((b) => Number(b.dataset.day));
const preview = () => el.querySelector(".sched-preview")!.textContent;

/** The time input of the one pane on screen, checked to be the named one. */
function visibleTime(pane: string): HTMLInputElement {
  const shown = [...el.querySelectorAll<HTMLElement>(".sched-pane")].filter((p) => p.style.display !== "none");
  expect(shown.map((p) => p.dataset.pane)).toEqual([pane]);
  return shown[0].querySelector<HTMLInputElement>('input[type="time"]')!;
}
function setTime(pane: string, value: string) {
  const input = visibleTime(pane);
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("the schedule picker's time", () => {
  it("saves and previews the time set in the Weekly pane", async () => {
    picker.mount(el, { tz: "UTC" });
    switchTo("weekly");
    for (const day of [2, 4, 5]) toggleDay(day); // from the Mon-Fri default to Mon, Wed
    setTime("weekly", "14:00");
    expect(await picker.resolve(el)).toEqual({ ok: true, schedule: "0 14 * * 1,3", tz: "UTC" });
    expect(preview()).toContain("Every Mon, Wed at 2:00 PM");
  });

  it("saves and previews the time set in the Daily pane", async () => {
    picker.mount(el, { tz: "UTC" });
    setTime("daily", "07:30");
    expect(await picker.resolve(el)).toMatchObject({ ok: true, schedule: "30 7 * * *" });
    expect(preview()).toContain("Every day at 7:30 AM");
  });

  it.each([["weekly", "daily"], ["daily", "weekly"]])("carries a time set in %s over to %s", (from, to) => {
    picker.mount(el, { tz: "UTC" });
    switchTo(from);
    setTime(from, "16:45");
    switchTo(to);
    expect(visibleTime(to).value).toBe("16:45");
  });

  it("opens an existing weekly schedule at its own time and days, and gives it back untouched", async () => {
    picker.mount(el, { schedule: "30 14 * * 1,3", tz: "UTC" });
    expect(visibleTime("weekly").value).toBe("14:30");
    expect(activeDays()).toEqual([1, 3]);
    expect(preview()).toContain("Every Mon, Wed at 2:30 PM");
    expect(await picker.resolve(el)).toEqual({ ok: true, schedule: "30 14 * * 1,3", tz: "UTC" });
  });

  it("moves an existing weekly schedule to a new time", async () => {
    picker.mount(el, { schedule: "30 14 * * 1,3", tz: "UTC" });
    setTime("weekly", "18:05");
    expect(await picker.resolve(el)).toMatchObject({ ok: true, schedule: "5 18 * * 1,3" });
  });

  it.each([["daily", "0 9 * * *"], ["weekly", "0 9 * * 1,3"]])("falls back to 9:00 when the %s time is cleared", async (pane, expected) => {
    picker.mount(el, { schedule: pane === "daily" ? "30 14 * * *" : "30 14 * * 1,3", tz: "UTC" });
    setTime(pane, "");
    expect(await picker.resolve(el)).toMatchObject({ ok: true, schedule: expected });
    expect(preview()).toContain("9:00 AM");
  });
});
