// A review that never finished (LAX closed while the skeptic ran) left its
// probe folder in the chunk's tree, and "was it there when we started" then
// read it as the project's own: the next worker's lint ran over it, 6,107
// errors, and the worker changed the project's lint scope to get past them
// (Shop Helper, 2026-11-28).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clearLeftoverProbes } from "./leftover-probes.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function project(repo: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "lax-leftover-probes-"));
  dirs.push(dir);
  if (repo) execFileSync("git", ["init", "-q"], { cwd: dir });
  return dir;
}

function probeIn(dir: string): string {
  mkdirSync(join(dir, ".skeptic"), { recursive: true });
  const file = join(dir, ".skeptic", "probe.test.ts");
  writeFileSync(file, "it('breaks', () => {});\n");
  return file;
}

describe("clearLeftoverProbes", () => {
  it("is the engine's folder when there is none", () => {
    expect(clearLeftoverProbes(project(true), ".skeptic")).toBe(true);
  });

  it("removes a folder the project's history does not track, and calls it the engine's", () => {
    const dir = project(true);
    probeIn(dir);
    expect(clearLeftoverProbes(dir, ".skeptic")).toBe(true);
    expect(existsSync(join(dir, ".skeptic"))).toBe(false);
  });

  it("leaves a folder the project tracks, and calls it the project's", () => {
    const dir = project(true);
    const file = probeIn(dir);
    execFileSync("git", ["add", "-f", ".skeptic/probe.test.ts"], { cwd: dir });
    expect(clearLeftoverProbes(dir, ".skeptic")).toBe(false);
    expect(existsSync(file)).toBe(true);
  });

  it("deletes nothing where it cannot ask git", () => {
    const dir = project(false);
    const file = probeIn(dir);
    expect(clearLeftoverProbes(dir, ".skeptic")).toBe(false);
    expect(existsSync(file)).toBe(true);
  });
});
