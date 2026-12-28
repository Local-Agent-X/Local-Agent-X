// What a stamp reader loads. The config, the sandbox and most tools read
// internal-args.ts, so whatever it imports at run time loads with each of
// them, and starts its own work there: a yes that pulled in the tool registry
// had loading the config start PowerShell.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

/** The modules a source file loads when it runs: type-only imports are erased. */
function loads(file: string): string[] {
  const source = readFileSync(join(import.meta.dirname, file), "utf8");
  return [...source.matchAll(/^(?:import|export)\s(?!type\b)(?:[^;"']*?\sfrom\s+)?["']([^"']+)["'];/gm)].map((m) => m[1]);
}

it("a yes is read without loading anything else", () => {
  expect(loads("owner-yes.ts")).toEqual([]);
  expect(loads("internal-args.ts")).toEqual(["./owner-yes.js"]);
});
