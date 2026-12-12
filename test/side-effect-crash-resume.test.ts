/**
 * R2 item 14: real process termination at side-effect boundaries.
 *
 * Each first run exits abruptly from a durable journal hook. A new Node
 * process then reconstructs the runtime against the same operation store.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const fixture = resolve("test/fixtures/side-effect-crash-worker.ts");

// Every child is a new Node process that loads the dispatch path through tsx,
// which is seconds each on a busy machine, so each child gets CHILD_TIMEOUT_MS.
// A test's own budget is the rounds of children it starts one after another:
// the suite's default is one round and a half, and the restart-sweep test runs
// three, so it timed out on a slow runner with every child inside its budget.
// The limit is there to stop a hung child, not to time a healthy one: a child
// whose tsx transform cache is cold (every CI runner) took over 10 s beside
// the rest of the suite, and was killed mid-run with nothing wrong (two
// concurrent children here: 4.9 s idle, about 8 s beside seven more runs with
// a warm cache, killed at 10 s with a cold one).
const CHILD_TIMEOUT_MS = 30_000;
const rounds = (count: number): number => count * CHILD_TIMEOUT_MS + 5_000;
let root: string;
let ledger: string;

function run(
  opId: string,
  phase = "",
  effectClass: "keyed-mutation" | "non-idempotent" = "keyed-mutation",
) {
  return spawnSync(process.execPath, [
    "--import=tsx", fixture, "dispatch", ledger, opId, `call-${opId}`, effectClass, phase,
  ], {
    cwd: process.cwd(),
    env: { ...process.env, LAX_DATA_DIR: root, LAX_DISABLE_OS_KEYCHAIN: "1" },
    encoding: "utf-8",
    timeout: CHILD_TIMEOUT_MS,
  });
}

function runAsync(
  opId: string,
  phase = "",
  effectClass: "keyed-mutation" | "non-idempotent" = "keyed-mutation",
): Promise<{ status: number | null; stderr: string }> {
  return new Promise((resolveExit, reject) => {
    const child = spawn(process.execPath, [
      "--import=tsx", fixture, "dispatch", ledger, opId, `call-${opId}`, effectClass, phase,
    ], {
      cwd: process.cwd(),
      env: { ...process.env, LAX_DATA_DIR: root, LAX_DISABLE_OS_KEYCHAIN: "1" },
      stdio: ["ignore", "ignore", "pipe"],
      timeout: CHILD_TIMEOUT_MS,
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.once("error", reject);
    child.once("exit", status => resolveExit({ status, stderr }));
  });
}

async function expectAsyncStatuses(
  processes: Array<Promise<{ status: number | null; stderr: string }>>,
  expected: number[],
): Promise<void> {
  const results = await Promise.all(processes);
  expect(results.map(result => result.status), results.map(result => result.stderr).join("\n")).toEqual(expected);
}

function ledgerRows(): Array<{ opId: string; key?: string }> {
  try {
    return readFileSync(ledger, "utf-8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  } catch {
    return [];
  }
}

function childResult<T>(stdout: string): T {
  const marker = stdout.lastIndexOf("@@RESULT@@");
  if (marker < 0) throw new Error(`child result marker missing: ${stdout}`);
  return JSON.parse(stdout.slice(marker + "@@RESULT@@".length)) as T;
}

function seedRecoverableOp(opId: string): void {
  const dir = join(root, "operations", opId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "operation.json"), JSON.stringify({
    id: opId,
    type: "mission",
    task: `resume ${opId}`,
    lane: "background",
    status: "running",
    visibility: "private",
    createdAt: new Date().toISOString(),
    attemptCount: 0,
    retryPolicy: { maxRecoveryAttempts: 3, backoffMs: [0] },
    canonical: { flagValue: true, state: "running", leaseOwner: null, leaseExpiresAt: null },
  }, null, 2));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lax-side-effect-crash-"));
  ledger = join(root, "external-ledger.jsonl");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("persisted side-effect journal crash/restart/resume", () => {
  it("executes one non-idempotent effect across concurrent runtimes", async () => {
    await expectAsyncStatuses([
      runAsync("same-operation", "", "non-idempotent"),
      runAsync("same-operation", "", "non-idempotent"),
    ], [0, 0]);
    expect(ledgerRows().filter(row => row.opId === "same-operation")).toHaveLength(1);
  }, rounds(1));

  it("runs once when the process dies after prepare but before the effect", () => {
    expect(run("before", "prepared").status).toBe(86);
    expect(ledgerRows()).toHaveLength(0);

    const resumed = run("before");
    expect(resumed.status).toBe(0);
    expect(childResult<{ content: string }>(resumed.stdout).content).toContain("receipt:before");
    expect(ledgerRows().filter(row => row.opId === "before")).toHaveLength(1);
  }, rounds(2));

  it("uses the pinned external key after effect-before-result death", () => {
    expect(run("after-effect", "effect_returned").status).toBe(86);
    expect(ledgerRows().filter(row => row.opId === "after-effect")).toHaveLength(1);

    const resumed = run("after-effect");
    expect(resumed.status).toBe(0);
    expect(childResult<{ content: string }>(resumed.stdout).content).toContain("receipt:after-effect");
    expect(ledgerRows().filter(row => row.opId === "after-effect")).toHaveLength(1);
  }, rounds(2));

  it("returns the recorded result after result persistence but before turn commit", () => {
    expect(run("after-result", "completed").status).toBe(86);
    expect(ledgerRows().filter(row => row.opId === "after-result")).toHaveLength(1);

    const resumed = run("after-result");
    expect(resumed.status).toBe(0);
    expect(childResult<{ content: string }>(resumed.stdout).content).toContain("receipt:after-result");
    expect(ledgerRows().filter(row => row.opId === "after-result")).toHaveLength(1);
  }, rounds(2));

  it("requires explicit reconciliation for an ambiguous non-idempotent outcome", () => {
    expect(run("ambiguous", "effect_returned", "non-idempotent").status).toBe(86);
    expect(ledgerRows().filter(row => row.opId === "ambiguous")).toHaveLength(1);

    const resumed = run("ambiguous", "", "non-idempotent");
    expect(resumed.status).toBe(0);
    const result = childResult<{ content: string; isError?: boolean }>(resumed.stdout);
    expect(result.isError).toBe(true);
    expect(result.content).toContain("reconciliation_required");
    expect(ledgerRows().filter(row => row.opId === "ambiguous")).toHaveLength(1);
  }, rounds(2));

  it("preserves two concurrent operation journals through the restart sweep", async () => {
    await expectAsyncStatuses([
      runAsync("concurrent-a", "effect_returned"),
      runAsync("concurrent-b", "effect_returned"),
    ], [86, 86]);
    seedRecoverableOp("concurrent-a");
    seedRecoverableOp("concurrent-b");

    const swept = spawnSync(process.execPath, ["--import=tsx", fixture, "sweep", ledger], {
      cwd: process.cwd(),
      env: { ...process.env, LAX_DATA_DIR: root, LAX_DISABLE_OS_KEYCHAIN: "1" },
      encoding: "utf-8",
      timeout: CHILD_TIMEOUT_MS,
    });
    expect(swept.status).toBe(0);
    const outcomes = childResult<Array<{ opId: string; outcome: { kind: string } }>>(swept.stdout);
    expect(outcomes.filter(row => row.opId.startsWith("concurrent-")).map(row => row.outcome.kind).sort())
      .toEqual(["recovered", "recovered"]);

    await expectAsyncStatuses([runAsync("concurrent-a"), runAsync("concurrent-b")], [0, 0]);
    expect(ledgerRows().filter(row => row.opId === "concurrent-a")).toHaveLength(1);
    expect(ledgerRows().filter(row => row.opId === "concurrent-b")).toHaveLength(1);
  }, rounds(3));
});
