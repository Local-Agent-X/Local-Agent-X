/**
 * Every looping animation in the window steps instead of gliding.
 *
 * A loop that changes every frame makes the window redraw 60 times a second
 * for as long as it is on screen. Measured 2026-11-29 in Chrome on Windows,
 * the LAX page sitting idle: the home screen's breathing art took 12.7% of a
 * CPU core (4.3% with no animation), one 8px pulsing status dot ~17%. Stepped
 * (`steps()` or the `--loop-steps` token in app.css), each was within noise of
 * no animation at all. These run for as long as a build runs or the home
 * screen is open, so a gliding one is a cost the user pays all day.
 *
 * GLIDES lists the loops that may glide, each with why: they show only while
 * the user is acting, for seconds.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const PUBLIC = join(process.cwd(), "public");

const GLIDES: Record<string, string> = {
  spin: "a loading spinner, shown while one tool call runs; a stepped rotation reads as stutter",
  "browser-tab-spin": "a browser tab's loading spinner, shown while a page loads",
  "pulse-mic": "the mic button while the user is speaking",
  "pulse-dictate": "the dictate button while the user is dictating",
};

/** Every `animation:` value in a stylesheet or inline style, with where it is. */
function animationValues(text: string, file: string): Array<{ value: string; where: string }> {
  const out: Array<{ value: string; where: string }> = [];
  for (const m of text.matchAll(/(?<![-\w])animation\s*:\s*([^;}"]+)/g)) {
    const line = text.slice(0, m.index).split("\n").length;
    out.push({ value: m[1].trim(), where: `${file}:${line}` });
  }
  return out;
}

/** The comma-separated animations of one shorthand value (commas inside
 *  parentheses, as in steps(6, jump-none), do not split). */
function splitAnimations(value: string): string[] {
  const parts: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "(") depth++;
    else if (value[i] === ")") depth--;
    else if (value[i] === "," && depth === 0) { parts.push(value.slice(start, i).trim()); start = i + 1; }
  }
  parts.push(value.slice(start).trim());
  return parts;
}

function uiSources(): Array<{ file: string; text: string }> {
  const css = readdirSync(join(PUBLIC, "css")).filter((f) => f.endsWith(".css")).map((f) => `css/${f}`);
  return [...css, "app.html"].map((file) => ({ file, text: readFileSync(join(PUBLIC, file), "utf-8") }));
}

describe("looping animations in the window", () => {
  it("step, unless named in GLIDES", () => {
    const gliding: string[] = [];
    for (const { file, text } of uiSources()) {
      for (const { value, where } of animationValues(text, file)) {
        for (const anim of splitAnimations(value)) {
          if (!/\binfinite\b/.test(anim)) continue;
          if (/\bsteps\(|var\(--loop-steps\)/.test(anim)) continue;
          const name = anim.split(/\s+/).find((w) => GLIDES[w] !== undefined);
          if (!name) gliding.push(`${where}: ${anim}`);
        }
      }
    }
    expect(gliding).toEqual([]);
  });

  it("finds the loops it checks", () => {
    // Guards the scan: a parser that matched nothing would pass the test above.
    const all = uiSources().flatMap(({ file, text }) => animationValues(text, file).map((a) => a.value));
    expect(all.some((v) => v.includes("heroBreathe") && v.includes("infinite"))).toBe(true);
    expect(all.some((v) => v.includes("var(--loop-steps)"))).toBe(true);
  });
});
