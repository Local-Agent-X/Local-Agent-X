import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ATTEMPTS, runWithRetry } from "../scripts/ci-retry.mjs";

function harness(statuses: number[]) {
  const calls: string[][] = [];
  const slept: number[] = [];
  const warnings: string[] = [];
  const status = runWithRetry(["npm", "ci"], {
    run: (cmd: string[]) => { calls.push(cmd); return statuses[calls.length - 1] ?? 0; },
    sleep: (s: number) => { slept.push(s); },
    warn: (line: string) => { warnings.push(line); },
  });
  return { status, calls, slept, warnings };
}

describe("ci-retry", () => {
  it("runs a passing install once and never waits", () => {
    const r = harness([0]);
    expect(r).toMatchObject({ status: 0, slept: [], warnings: [] });
    expect(r.calls).toEqual([["npm", "ci"]]);
  });

  it("retries a failed install with growing waits, and succeeds when a later try does", () => {
    const r = harness([1, 1, 0]);
    expect(r.status).toBe(0);
    expect(r.calls).toHaveLength(3);
    expect(r.slept).toEqual([15, 30]);
    expect(r.warnings[0]).toMatch(/^::warning::attempt 1 of 'npm ci' failed \(exit 1\); retrying$/);
  });

  it("gives up after three tries with the command's own exit code", () => {
    const r = harness([1, 1, 7]);
    expect(r.status).toBe(7);
    expect(r.calls).toHaveLength(ATTEMPTS);
    expect(r.slept).toEqual([15, 30]);
  });
});

describe("the security workflow's installs", () => {
  const yml = readFileSync(join(process.cwd(), ".github/workflows/security.yml"), "utf8");

  it("every npm ci goes through ci-retry, so one download blip cannot sink a job", () => {
    const bare = yml.split("\n").filter((line) => /run:\s*npm ci\b/.test(line));
    expect(bare).toEqual([]);
    expect(yml.match(/run: node (\.\.\/)?scripts\/ci-retry\.mjs npm ci\r?\n/g)?.length).toBeGreaterThanOrEqual(6);
  });

  it("the desktop install, run from desktop/, reaches the script from there", () => {
    expect(yml).toMatch(/working-directory: desktop\r?\n\s+run: node \.\.\/scripts\/ci-retry\.mjs npm ci/);
  });

  it("retries installs only, never a test or a check", () => {
    const retried = [...yml.matchAll(/node (?:\.\.\/)?scripts\/ci-retry\.mjs (.+)/g)].map((m) => m[1].trim());
    expect(retried.every((cmd) => cmd === "npm ci")).toBe(true);
  });
});
