import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ nativeTheme: { shouldUseDarkColors: true } }));

import { buildSplashDataUrl } from "./splash";

const css = readFileSync(resolve(__dirname, "../../public/css/app.css"), "utf-8");

function auroraAccent(selector: string): string {
  const start = css.indexOf(`${selector}{`);
  const accent = start < 0 ? null : css.slice(start, css.indexOf("}", start)).match(/--accent:(#[0-9a-f]+)/);
  if (!accent) throw new Error(`no --accent in ${selector}`);
  return accent[1];
}

describe("loading screen accent", () => {
  it.each([
    ["dark", 'html[data-palette="aurora"]'],
    ["system", 'html[data-palette="aurora"]'],
    ["light", 'html[data-palette="aurora"][data-theme="light"]'],
  ] as const)("%s uses the Aurora accent for the phrase rain and the page", (theme, selector) => {
    const accent = auroraAccent(selector);
    const html = decodeURIComponent(buildSplashDataUrl(theme));
    expect(html).toContain(`cx.fillStyle='${accent}'`);
    expect(html).toContain(`:root{--accent:${accent};}`);
  });
});
