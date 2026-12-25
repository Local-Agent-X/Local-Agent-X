import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getRuntimeConfig, setRuntimeConfig } from "../src/config.js";
import { getVersionEffectiveness } from "../src/protocols/learned-effectiveness.js";

const fixture = resolve("test/fixtures/folder-lock-contention-worker.ts");
let root: string;

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "folder-lock-contention-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A crashed process's lock, which every worker finds and tries to reclaim. */
function leaveDeadLock(lock: string): void {
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, "dead-token"), JSON.stringify({ pid: 99_999_999 }));
  const stale = new Date(Date.now() - 10_000);
  utimesSync(lock, stale, stale);
}

async function runTogether(mode: "counter" | "ledger", workers: number, rounds: number): Promise<void> {
  let failure: string | null = null;
  const done = Array.from({ length: workers }, (_, id) => new Promise<void>((resolveExit, reject) => {
    const child = spawn(process.execPath, ["--import=tsx", fixture, mode, root, String(id), String(rounds)], {
      env: { ...process.env, LAX_DATA_DIR: join(root, "data"), LAX_WORKSPACE: join(root, "workspace") },
      windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code !== 0) failure ??= `worker ${id} exited ${code}: ${stderr}`;
      resolveExit();
    });
  }));
  while (!failure && !done.every((_, id) => existsSync(join(root, `ready-${id}`)))) {
    await new Promise((wait) => setTimeout(wait, 10));
  }
  writeFileSync(join(root, "go"), "go");
  await Promise.all(done);
  expect(failure).toBeNull();
}

describe("folder lock between processes", () => {
  it("never lets two in at once, and loses no change, starting from a dead process's lock", async () => {
    leaveDeadLock(join(root, "counter.lock"));
    writeFileSync(join(root, "counter"), "0");
    await runTogether("counter", 4, 25);
    expect(readFileSync(join(root, "counter"), "utf-8")).toBe("100");
    expect(readdirSync(root).filter((name) => name.startsWith("counter.lock"))).toEqual([]);
  });

  // The ledger used to refuse at once when another process held it, and the
  // outcome it was asked to record was dropped with a warning.
  it("the learned-outcome ledger records every outcome several processes write at once", async () => {
    const ledger = join(root, "workspace", "protocols", "effectiveness");
    leaveDeadLock(join(ledger, ".ledger-lock"));
    await runTogether("ledger", 3, 5);
    const before = getRuntimeConfig();
    setRuntimeConfig({ ...before, workspace: join(root, "workspace") });
    try {
      expect(getVersionEffectiveness("learned-contended", "v1")).toMatchObject({ total: 15, clean: 15 });
    } finally { setRuntimeConfig(before); }
    expect(readdirSync(ledger)).toEqual(["outcomes"]);
  });
});
