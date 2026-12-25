// A rolling update that keeps failing clears the state a stuck update leaves
// behind, once per streak, and says so. The failures come from the real
// applyRollingUpdate, and the health record and the repair are the real ones;
// everything that would fetch, build, copy or delete an update is stood in.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { StagedRollingUpdate } from "./update-staging.js";

const calls = vi.hoisted(() => ({
  readyUpdate: vi.fn(), takeReady: vi.fn(),
  prepareGit: vi.fn(), landGit: vi.fn(), discardGit: vi.fn(),
  prepareRolling: vi.fn(), landRolling: vi.fn(), discardRolling: vi.fn(),
  discardStaged: vi.fn(), newestPublishedCommit: vi.fn(),
  recoverPendingUpdate: vi.fn(),
  validateExtractedUpdate: vi.fn(), syncLiveDeps: vi.fn(), isDeferrableFileLock: vi.fn(),
}));

vi.mock("./update-staging.js", () => ({ readyUpdate: calls.readyUpdate, takeReady: calls.takeReady }));
vi.mock("./update-git-prepare.js", () => ({ prepareGitUpdate: calls.prepareGit, discardGitStaged: calls.discardGit }));
vi.mock("./update-git-land.js", () => ({ landGitUpdate: calls.landGit }));
vi.mock("./update-rolling.js", () => ({
  prepareRollingUpdate: calls.prepareRolling, landRollingUpdate: calls.landRolling, discardRollingStaged: calls.discardRolling,
}));
vi.mock("./update-background.js", () => ({ discardStaged: calls.discardStaged, newestPublishedCommit: calls.newestPublishedCommit }));
vi.mock("./ota-update.js", () => ({ OTAManager: class { recoverPendingUpdate = calls.recoverPendingUpdate; } }));
// Only re-exported by the pipeline; no case here reaches them.
vi.mock("./update-extracted-validation.js", () => ({ validateExtractedUpdate: calls.validateExtractedUpdate }));
vi.mock("./update-live-deps.js", () => ({ syncLiveDeps: calls.syncLiveDeps, isDeferrableFileLock: calls.isDeferrableFileLock }));

const { applyRollingUpdate } = await import("./update-pipeline.js");
const { acquireGlobalSelfEditLock, releaseGlobalSelfEditLock } = await import("./self-edit/global-lock.js");
const { getLaxDir } = await import("./lax-data-dir.js");
const { readUpdateHealth, recordUpdateSuccess } = await import("./update-recovery.js");

const TARGET = "b".repeat(40);
const FAILURE = "download terminated";
const gate = { ok: true, skipped: false, durationMs: 0, detail: "" };
const staged: StagedRollingUpdate = {
  route: "rolling", base: "a".repeat(40), target: TARGET, upstream: TARGET, preparedAt: 0,
  gates: { deps: gate, build: gate, bind: gate, smoke: gate }, depsChanged: false,
  extractDir: "no-such-extract", version: "main-x", desktopDepsChanged: false,
};
const landed = { ok: true, fromCommit: "aaaaaaa", toCommit: "bbbbbbb", detail: "landed" };

let installDir = "";

/** The repair deletes under the data folder: it must be this file's throwaway one. */
function expectThrowawayDataFolder(): void {
  expect(process.env.LAX_DATA_DIR).toBeUndefined();
  expect(getLaxDir()).toBe(join(homedir(), ".lax"));
  expect(getLaxDir().startsWith(join(tmpdir(), "lax-home-"))).toBe(true);
}

/** What a stuck update leaves behind: a rollback journal and half a download. */
const leftovers = () => [
  join(getLaxDir(), "update-rollback", "transaction.json"),
  join(getLaxDir(), "updates", `main-${TARGET}-verified.tar.gz`),
];

function plantLeftovers(): void {
  for (const file of leftovers()) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "left by a stuck update");
  }
}

function expectLeftoversKept(): void {
  expect(leftovers().map((file) => existsSync(file))).toEqual([true, true]);
}

function expectLeftoversCleared(): void {
  expect(leftovers().map((file) => existsSync(dirname(file)))).toEqual([false, false]);
}

const update = () => applyRollingUpdate(installDir, "token");

async function failUpdate(): Promise<string> {
  calls.prepareRolling.mockRejectedValueOnce(new Error(FAILURE));
  const result = await update();
  expect(result).toMatchObject({ ok: false, detail: expect.stringContaining(FAILURE) });
  return result.detail;
}

beforeAll(() => {
  expectThrowawayDataFolder();
  installDir = mkdtempSync(join(tmpdir(), "lax-update-repair-"));
});

beforeEach(() => {
  expectThrowawayDataFolder();
  for (const fn of Object.values(calls)) fn.mockReset();
  recordUpdateSuccess(getLaxDir());
  for (const file of leftovers()) rmSync(dirname(file), { recursive: true, force: true });
  calls.prepareRolling.mockResolvedValue({ ...landed, detail: "prepared", staged });
  calls.landRolling.mockResolvedValue(landed);
  calls.discardRolling.mockResolvedValue(undefined);
});

afterEach(() => { expect(readdirSync(installDir)).toEqual([]); });

afterAll(() => { rmSync(installDir, { recursive: true, force: true }); });

describe("applyRollingUpdate after repeated failures", () => {
  it("only counts the first failure: leftover state stays and no repair is marked", async () => {
    plantLeftovers();

    expect(await failUpdate()).toBe(FAILURE);

    expectLeftoversKept();
    expect(readUpdateHealth(getLaxDir())).toEqual({ consecutiveFailures: 1, lastError: FAILURE, repairAttempted: false });
  });

  it.each([
    { stage: "recovering the interrupted update", fail: calls.recoverPendingUpdate },
    { stage: "preparing", fail: calls.prepareRolling },
    { stage: "landing", fail: calls.landRolling },
  ])("clears the leftover state on the second failure in a row, here while $stage, and releases the lock", async ({ fail }) => {
    plantLeftovers();
    const settings = join(getLaxDir(), "settings.json");
    const settingsBefore = readFileSync(settings, "utf-8");
    await failUpdate();
    fail.mockRejectedValueOnce(new Error("disk full"));

    const result = await update();

    expect(result.ok).toBe(false);
    expect(result.detail).toContain("disk full");
    expect(result.detail).toMatch(/failed 2 times/);
    expect(result.detail).toMatch(/cleared/);
    expect(result.detail).toMatch(/try updating again/i);
    expectLeftoversCleared();
    expect(readFileSync(settings, "utf-8")).toBe(settingsBefore);
    expect(readUpdateHealth(getLaxDir())).toEqual({ consecutiveFailures: 2, lastError: "disk full", repairAttempted: true });
    const lock = await acquireGlobalSelfEditLock({ task: "next update" });
    await releaseGlobalSelfEditLock(lock.nonce);
    expect(lock.acquired).toBe(true);
  });

  it("repairs once per streak: a third failure clears nothing and claims nothing", async () => {
    plantLeftovers();
    await failUpdate();
    await failUpdate();
    expectLeftoversCleared();
    plantLeftovers();

    expect(await failUpdate()).toBe(FAILURE);

    expectLeftoversKept();
    expect(readUpdateHealth(getLaxDir())).toMatchObject({ consecutiveFailures: 3, repairAttempted: true });
  });

  it("marks the repair but claims no clearing when there was nothing to clear", async () => {
    await failUpdate();

    expect(await failUpdate()).toBe(FAILURE);

    expect(readUpdateHealth(getLaxDir())).toMatchObject({ consecutiveFailures: 2, repairAttempted: true });
  });

  it.each([
    { success: "an installed update", prepared: { ...landed, detail: "prepared", staged }, lands: 1 },
    { success: "already up to date", prepared: { ...landed, detail: "Already up to date." }, lands: 0 },
  ])("starts the count again after $success", async ({ prepared, lands }) => {
    plantLeftovers();
    await failUpdate();
    calls.prepareRolling.mockResolvedValueOnce(prepared);
    expect(await update()).toMatchObject({ ok: true });
    expect(calls.landRolling).toHaveBeenCalledTimes(lands);
    expect(readUpdateHealth(getLaxDir())).toEqual({ consecutiveFailures: 0, repairAttempted: false });

    expect(await failUpdate()).toBe(FAILURE);

    expectLeftoversKept();
    expect(readUpdateHealth(getLaxDir())).toMatchObject({ consecutiveFailures: 1, repairAttempted: false });
  });

  it("keeps the count when the prepared version no longer fits the install and did not land", async () => {
    plantLeftovers();
    await failUpdate();
    calls.landRolling.mockResolvedValueOnce({ ...landed, ok: false, stale: true, detail: "This install changed." });

    expect(await update()).toMatchObject({ ok: false, detail: "This install changed." });

    expect(readUpdateHealth(getLaxDir())).toEqual({ consecutiveFailures: 1, lastError: FAILURE, repairAttempted: false });
    expect(calls.discardRolling).toHaveBeenCalledExactlyOnceWith(staged, expect.anything());
    expectLeftoversKept();

    expect(await failUpdate()).toMatch(/failed 2 times/);
    expectLeftoversCleared();
  });

  it("repairs again in a new streak after a success", async () => {
    plantLeftovers();
    await failUpdate();
    await failUpdate();
    expectLeftoversCleared();
    expect(await update()).toMatchObject({ ok: true });
    plantLeftovers();

    await failUpdate();
    expectLeftoversKept();
    expect(await failUpdate()).toMatch(/failed 2 times/);

    expectLeftoversCleared();
    expect(readUpdateHealth(getLaxDir())).toMatchObject({ consecutiveFailures: 2, repairAttempted: true });
  });
});
