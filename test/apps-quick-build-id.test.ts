// @vitest-environment happy-dom
/// <reference lib="dom" />
/**
 * The Apps page's quick build (public/js/apps-build-entry.js) names the app it
 * opens from the description. The editor keys the app's chat and its folder on
 * that id, so two different apps must never be opened under one id, also when
 * the description has no letter or digit an app id may hold.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { runInThisContext } from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const g = globalThis as unknown as Record<string, any>;
const enterIdeView = vi.fn();
let box: HTMLInputElement;

/** What a click on the quick button opens the editor with. */
function quickBuild(description: string): unknown[] {
  box.value = description;
  g.sendAppsChatQuick();
  return enterIdeView.mock.lastCall!;
}

beforeAll(() => {
  box = document.createElement("input");
  box.id = "apps-chat-input";
  document.body.appendChild(box);
  g.enterIdeView = enterIdeView;
  for (const f of ["shared-escape.js", "apps-build-entry.js"]) runInThisContext(readFileSync(join(here, "../public/js", f), "utf8"));
});
beforeEach(() => enterIdeView.mockClear());

describe("the id of a quick build", () => {
  it.each([
    ["Russian", "список покупок", "трекер привычек"],
    ["Chinese", "购物清单", "习惯追踪器"],
    ["Arabic", "قائمة التسوق", "متتبع العادات"],
    ["Hindi", "खरीदारी की सूची", "आदत ट्रैकर"],
    ["Korean", "쇼핑 목록", "습관 추적기"],
    ["Russian with an English word", "список покупок todo", "трекер привычек todo"],
  ])("is another one for each app described in %s", (_language, first, second) => {
    const ids = [first, second, first].map((d) => quickBuild(d)[0] as string);
    // "new-app" is what every such build was called before: an app of that name may exist.
    expect(new Set([...ids, "new-app"]).size).toBe(4);
    // The ids the server serves an app under (src/server/app-origins.ts).
    for (const id of ids) expect(id).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  });

  it("leaves the name and the build prompt in the user's own words", () => {
    expect(quickBuild("  список покупок  ").slice(1)).toEqual(["список покупок", null, "список покупок"]);
    expect(box.value).toBe("");
  });

  it.each([
    ["a recipe book", "a-recipe-book"],
    ["Pomodoro Timer!", "pomodoro-timer"],
    ["2048", "2048"],
    ["new app", "new-app"],
    ["a habit tracker with weekly charts and reminders", "a-habit-tracker-with-weekly-charts-and-r"],
  ])("is made from the letters and digits it can hold: %s", (description, id) => {
    expect(quickBuild(description)[0]).toBe(id);
    expect(quickBuild(description)[0]).toBe(id);
  });

  it.each(["", "   "])("an empty box opens nothing: %j", (description) => {
    box.value = description;
    g.sendAppsChatQuick();
    expect(enterIdeView).not.toHaveBeenCalled();
  });
});
