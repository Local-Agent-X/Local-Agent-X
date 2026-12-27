// app.html's classic scripts share one global scope, so a second top-level
// `function esc` in any of them silently replaces the first for every caller on
// the page. The Agents page modules call that same page-wide `esc`.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const publicDir = join(process.cwd(), "public");
const read = (path: string) => readFileSync(join(publicDir, path), "utf8");

const pageScripts = [...read("app.html").matchAll(/<script\b(?![^>]*\btype="module")[^>]*\bsrc="\/(js\/[^"?]+)/g)].map((m) => m[1]);
const agentsModules = readdirSync(join(publicDir, "js", "agents")).filter((f) => f.endsWith(".js")).map((f) => `js/agents/${f}`);

/** Declared at the top level: a copy inside a function is indented and stays its own. */
const declaresEsc = (path: string) => /^(?:export\s+)?(?:async\s+)?(?:function|const|let|var)\s+esc\b/m.test(read(path));

describe("the page-wide esc", () => {
  it("is declared by shared-escape.js and by no other script app.html loads", () => {
    expect(pageScripts).toContain("js/apps.js");
    expect(pageScripts).toContain("js/protocols.js");
    expect(pageScripts.filter(declaresEsc)).toEqual(["js/shared-escape.js"]);
  });

  it("is not declared again by an Agents page module", () => {
    expect(agentsModules).toContain("js/agents/templates.js");
    expect(agentsModules.filter(declaresEsc)).toEqual([]);
  });
});
