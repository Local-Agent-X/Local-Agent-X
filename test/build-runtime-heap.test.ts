/**
 * The compile every install runs (startup reconcile, the update's build gate)
 * must not depend on the machine's default V8 heap. That default scales with
 * RAM: on a 7.4 GB machine it is ~2 GB, and the compile needed 2.16 GB on
 * 2026-11-30, so a bare `tsc` crashed out of memory there, failed every update
 * at its build gate, and kept the app from starting after a pull.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const scripts = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf-8")).scripts as Record<string, string>;
const compileStep = () => scripts["build:runtime"].split("&&").map((s) => s.trim()).find((s) => /\btsc\b/.test(s));

describe("build:runtime compile heap", () => {
  it("runs tsc with an explicit heap of at least 4 GB", () => {
    const compile = compileStep();
    expect(compile, "build:runtime has no tsc step").toBeDefined();
    const heap = /--max-old-space-size=(\d+)/.exec(compile!);
    expect(heap, `tsc runs on the default heap: ${compile}`).not.toBeNull();
    expect(Number(heap![1])).toBeGreaterThanOrEqual(4096);
  });

  // npm ci's postinstall compiles too. With a bare `tsc` it aborted on an 8 GB
  // server (2026-12-22) and printed a crash in the middle of a good install.
  it("is the same command the install-time build runs", () => {
    const prebuild = readFileSync(join(process.cwd(), "scripts", "prebuild-dist.mjs"), "utf-8");
    expect(prebuild).toContain(`execSync("${compileStep()}"`);
    expect(prebuild).not.toMatch(/execSync\("(npx )?tsc\b/);
  });

  // A git worktree has no node_modules of its own: a step naming
  // node_modules/typescript by path failed every build there.
  it("finds TypeScript the way node finds a package, so a worktree compiles too", () => {
    expect(compileStep()).toBe("node --max-old-space-size=4096 scripts/tsc.mjs");
    const version = (createRequire(import.meta.url)("typescript/package.json") as { version: string }).version;
    expect(execFileSync(process.execPath, ["scripts/tsc.mjs", "--version"], { encoding: "utf8" }).trim()).toBe(`Version ${version}`);
    // The heap flag is the compiler's only while the compiler runs in that process.
    expect(readFileSync(join(process.cwd(), "scripts", "tsc.mjs"), "utf-8")).not.toMatch(/child_process|spawn|exec/);
  });
});
