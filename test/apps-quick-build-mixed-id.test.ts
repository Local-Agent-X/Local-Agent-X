// @vitest-environment happy-dom
/// <reference lib="dom" />
/**
 * A quick build's app id holds ASCII only. When the description also has letters
 * or numerals of another script, what is left of it does not tell two apps apart, so the
 * id must be the app's own (public/js/apps-build-entry.js).
 */
import { describe, it, expect, beforeAll, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { runInThisContext } from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const g = globalThis as unknown as Record<string, any>;
const enterIdeView = vi.fn();
let box: HTMLInputElement;

/** The ids the server serves an app under (src/server/app-origins.ts). */
const VALID_ID = /^[a-zA-Z0-9_-]{1,64}$/;

/** The id a click on the quick button opens the editor with. */
function quickId(description: string): string {
  box.value = description;
  g.sendAppsChatQuick();
  return enterIdeView.mock.lastCall![0];
}

/** Frozen: how an id was made before descriptions of mixed scripts got their own. */
function asciiSlug(description: string): string {
  return description.trim().slice(0, 40).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

beforeAll(() => {
  box = document.createElement("input");
  box.id = "apps-chat-input";
  document.body.appendChild(box);
  g.enterIdeView = enterIdeView;
  for (const f of ["shared-escape.js", "apps-build-entry.js"]) runInThisContext(readFileSync(join(here, "../public/js", f), "utf8"));
});

describe("the id of a quick build described in more than one script", () => {
  it.each([
    ["сайт на React", "игра на React", "react-"],
    ["список покупок todo", "трекер привычек todo", "todo-"],
    ["Калькулятор 2", "Список 2", "2-"],
    ["React 购物清单", "React 习惯追踪器", "react-"],
    ["React قائمة التسوق", "React متتبع العادات", "react-"],
    ["React खरीदारी की सूची", "React आदत ट्रैकर", "react-"],
    ["React 쇼핑 목록", "React 습관 추적기", "react-"],
    ["React λίστα αγορών", "React συνήθειες", "react-"],
    ["React รายการซื้อของ", "React ติดตามนิสัย", "react-"],
    // Numerals alone tell these apart.
    ["React १", "React २", "react-"],
    ["React ٣", "React ٤", "react-"],
    ["React ๑", "React ๒", "react-"],
    // The scripts part only after the 40 characters the id is cut from.
    ["Todo app with React, TypeScript, Tailwind для покупок", "Todo app with React, TypeScript, Tailwind для привычек", "todo-app-with-react-typescript-tailwin-"],
    ["a habit tracker with weekly charts and reminders на русском", "a habit tracker with weekly charts and reminders по-русски", "a-habit-tracker-with-weekly-charts-and-r-"],
  ])("%s and %s are two apps", (first, second, start) => {
    const ids = [quickId(first), quickId(second)];
    expect(ids[0]).not.toBe(ids[1]);
    for (const id of ids) {
      expect(id.startsWith(start)).toBe(true);
      expect(id.length).toBeGreaterThan(start.length);
      expect(id).toMatch(VALID_ID);
    }
  });

  it.each([
    ["a long ASCII part", "a".repeat(39) + "ж"],
    ["100,000 characters of ASCII first", "a".repeat(100_000) + "ж"],
    // Lower-casing makes two characters of each of these, so the slug outgrows the slice.
    ["letters that lower-case to more than one character", "ж" + "İ".repeat(39)],
  ])("stays within the length an app id may have: %s", (_what, description) => {
    expect(quickId(description)).toMatch(VALID_ID);
    expect(quickId(description)).not.toBe(quickId(description));
  });
});

describe("the id of a quick build with no letter or numeral of another script", () => {
  it.each([
    ["Pomodoro Timer!", "pomodoro-timer"],
    ["🎉 party planner 🎉", "party-planner"],
    ["to-do — “today”, 100 %", "to-do-today-100"],
    ["2048", "2048"],
    ["Café menu", "caf-menu"],
    ["Müller's shop", "m-ller-s-shop"],
    ["µ converter", "converter"],
    ["a habit tracker with weekly charts and reminders", "a-habit-tracker-with-weekly-charts-and-r"],
  ])("is made from the description alone: %s", (description, id) => {
    expect(quickId(description)).toBe(id);
  });

  it("is the same one as before for any mix of ASCII, punctuation and emoji", () => {
    const pieces = [..."abcxyzABCXYZ0123456789 -_.,!?/'\"", "—", "…", "«", "»", "№", "€", "🎉", "👩‍💻", "，"];
    let seed = 71710;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    let compared = 0;
    for (let i = 0; i < 2000; i++) {
      const description = Array.from({ length: 1 + next(60) }, () => pieces[next(pieces.length)]).join("");
      const before = asciiSlug(description);
      if (!before) continue; // nothing to make an id of: a fresh one
      expect(quickId(description), description).toBe(before);
      compared++;
    }
    expect(compared).toBeGreaterThan(1500);
  });
});
