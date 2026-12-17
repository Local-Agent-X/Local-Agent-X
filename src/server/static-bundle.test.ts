import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { bundlePart, getPageBundle } from "./static-bundle.js";

const PUBLIC_DIR = resolve("public");

describe("bundlePart", () => {
  it("keeps a file that parses, unchanged", () => {
    const part = bundlePart("/js/ok.js", "window.ok = 'fine';");
    expect(part).toContain("window.ok = 'fine';");
    expect(part).not.toContain("skipped");
  });

  it("leaves out a file that does not parse, and says so on the page", () => {
    // The 2026-12-17 break: an apostrophe inside a single-quoted string.
    const part = bundlePart("/js/broken.js", "const hint = 'the chat's colors';");
    expect(part).not.toContain("the chat's colors");
    expect(part).toContain("console.error(");
    expect(part).toContain("/js/broken.js was left out of the page bundle");
  });

  it("does not run the code it checks", () => {
    const g = globalThis as { bundleCheckRan?: boolean };
    bundlePart("/js/side-effect.js", "globalThis.bundleCheckRan = true;");
    expect(g.bundleCheckRan).toBeUndefined();
  });

  it("a page whose other files parse still runs them around a broken one", () => {
    const joined = [bundlePart("/js/a.js", "var a = 1;"), bundlePart("/js/b.js", "var b = 'x's';"), bundlePart("/js/c.js", "var c = 3;")].join("");
    const scope: Record<string, unknown> = {};
    new Function("console", `${joined}; this.a = a; this.c = c;`).call(scope, { error() {} });
    expect(scope).toEqual({ a: 1, c: 3 });
  });
});

describe("the shipped pages", () => {
  const pages = readdirSync(PUBLIC_DIR).filter((f) => f.endsWith(".html")).map((f) => f.slice(0, -".html".length));

  it("finds the pages", () => {
    expect(pages).toContain("app");
  });

  it.each(pages)("every script %s.html bundles parses", (page) => {
    const bundle = getPageBundle(page, PUBLIC_DIR);
    if (!bundle) return;
    const skipped = [...bundle.body.matchAll(/^\/\/# bundle: skipped (\S+)$/gm)].map((m) => m[1]);
    expect(skipped, `left out of ${join("public", `${page}.html`)}'s bundle`).toEqual([]);
  });
});
