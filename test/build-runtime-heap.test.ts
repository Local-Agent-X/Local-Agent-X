/**
 * The compile every install runs (startup reconcile, the update's build gate)
 * must not depend on the machine's default V8 heap. That default scales with
 * RAM: on a 7.4 GB machine it is ~2 GB, and the compile needed 2.16 GB on
 * 2026-11-30, so a bare `tsc` crashed out of memory there, failed every update
 * at its build gate, and kept the app from starting after a pull.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const scripts = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf-8")).scripts as Record<string, string>;

describe("build:runtime compile heap", () => {
  it("runs tsc with an explicit heap of at least 4 GB", () => {
    const steps = scripts["build:runtime"].split("&&").map((s) => s.trim());
    const compile = steps.find((s) => /\btsc\b/.test(s));
    expect(compile, "build:runtime has no tsc step").toBeDefined();
    const heap = /--max-old-space-size=(\d+)/.exec(compile!);
    expect(heap, `tsc runs on the default heap: ${compile}`).not.toBeNull();
    expect(Number(heap![1])).toBeGreaterThanOrEqual(4096);
  });
});
