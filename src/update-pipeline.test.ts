// An update never lands while a self-edit is changing the source tree. The
// machine-wide lock here is the real one, held the way a self-edit holds it;
// everything that would fetch, build, copy or delete an update is stood in.
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { StagedGitUpdate, StagedRollingUpdate, StagedUpdate } from "./update-staging.js";

const slot = vi.hoisted(() => ({ ready: null as unknown }));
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

const { applyGitUpdate, applyRollingUpdate, landPreparedUpdate } = await import("./update-pipeline.js");
const { acquireGlobalSelfEditLock, releaseGlobalSelfEditLock } = await import("./self-edit/global-lock.js");
const { getLaxDir } = await import("./lax-data-dir.js");
const { recordUpdateSuccess } = await import("./update-recovery.js");
const progress = await import("./update-progress.js");
const { restartWhenIdle, runningWork, _cancelPendingRestartForTest, RESTART_SETTLE_MS } = await import("./update-restart-gate.js");

const BASE = "a".repeat(40);
const TARGET = "b".repeat(40);
const NEWER = "c".repeat(40);
const SELF_EDIT = "self edit: rename a setting";

const gate = { ok: true, skipped: false, durationMs: 0, detail: "" };
const common = {
  base: BASE, target: TARGET, upstream: TARGET, preparedAt: 0,
  gates: { deps: gate, build: gate, bind: gate, smoke: gate }, depsChanged: false,
};
const gitStaged: StagedGitUpdate = {
  ...common, route: "git", worktree: "update-x", worktreePath: "no-such-worktree", branch: "update/x", desktopBuilt: false,
};
const rollingStaged: StagedRollingUpdate = {
  ...common, route: "rolling", extractDir: "no-such-extract", version: "main-x", desktopDepsChanged: false,
};
const landedOk = { ok: true, fromCommit: "aaaaaaa", toCommit: "bbbbbbb", detail: "landed" };

const routes = [
  { route: "git", staged: gitStaged as StagedUpdate, land: calls.landGit },
  { route: "rolling", staged: rollingStaged as StagedUpdate, land: calls.landRolling },
];
const entries = [
  { name: "applyGitUpdate", apply: applyGitUpdate, staged: gitStaged, prepare: calls.prepareGit, land: calls.landGit, discard: calls.discardGit },
  { name: "applyRollingUpdate", apply: applyRollingUpdate, staged: rollingStaged, prepare: calls.prepareRolling, land: calls.landRolling, discard: calls.discardRolling },
];

let installDir = "";
let selfEditNonce: string | undefined;
/** The task holding the lock each time a land stand-in ran. */
let lockTaskWhileLanding: Array<string | undefined> = [];

/** Who holds the real lock, or null when it is free: asked by trying to take it. */
async function lockHolder(): Promise<{ task?: string; ticket?: string } | null> {
  const attempt = await acquireGlobalSelfEditLock({ task: "who holds it" });
  if (!attempt.acquired) return attempt.holder ?? {};
  await releaseGlobalSelfEditLock(attempt.nonce);
  return null;
}

async function holdAsSelfEdit(): Promise<void> {
  const lock = await acquireGlobalSelfEditLock({ task: SELF_EDIT });
  expect(lock.acquired).toBe(true);
  selfEditNonce = lock.nonce;
}

async function expectSelfEditStillHolds(): Promise<void> {
  expect(await lockHolder()).toMatchObject({ task: SELF_EDIT, ticket: selfEditNonce });
}

function expectBusy(result: unknown): void {
  expect(result).toEqual({
    ok: false, held: true, fromCommit: "", toCommit: "",
    detail: expect.stringContaining("Another update or self_edit is currently running on this machine."),
  });
}

function expectNothingLanded(): void {
  expect(calls.landGit).not.toHaveBeenCalled();
  expect(calls.landRolling).not.toHaveBeenCalled();
}

beforeAll(() => {
  // The lock and the update-health record live here: never the real data folder.
  expect(process.env.LAX_DATA_DIR).toBeUndefined();
  expect(getLaxDir()).toBe(join(homedir(), ".lax"));
  expect(getLaxDir().startsWith(join(tmpdir(), "lax-home-"))).toBe(true);
  installDir = mkdtempSync(join(tmpdir(), "lax-update-pipeline-"));
});

beforeEach(() => {
  for (const fn of Object.values(calls)) fn.mockReset();
  slot.ready = null;
  lockTaskWhileLanding = [];
  recordUpdateSuccess(getLaxDir());
  calls.readyUpdate.mockImplementation(() => slot.ready);
  calls.takeReady.mockImplementation(() => { const r = slot.ready; slot.ready = null; return r; });
  calls.newestPublishedCommit.mockResolvedValue(TARGET);
  calls.prepareGit.mockResolvedValue({ ...landedOk, detail: "prepared", staged: gitStaged });
  calls.prepareRolling.mockResolvedValue({ ...landedOk, detail: "prepared", staged: rollingStaged });
  for (const discard of [calls.discardStaged, calls.discardGit, calls.discardRolling]) discard.mockResolvedValue(undefined);
  for (const land of [calls.landGit, calls.landRolling]) {
    land.mockImplementation(async () => { lockTaskWhileLanding.push((await lockHolder())?.task); return landedOk; });
  }
});

afterEach(async () => {
  await releaseGlobalSelfEditLock(selfEditNonce);
  selfEditNonce = undefined;
  expect(readdirSync(installDir)).toEqual([]);
});

afterAll(() => { rmSync(installDir, { recursive: true, force: true }); });

// A click that joins a background preparation takes its bar over, and the
// preparation no longer ends it. Refused for the lock, the click left it
// "installing" for good, and every restart waited for it.
describe("a click refused for the lock after it joined a preparation", () => {
  const installs = [
    { name: "landPreparedUpdate", ready: true, apply: () => landPreparedUpdate(installDir) },
    { name: "applyGitUpdate", ready: false, apply: () => applyGitUpdate(installDir, "token") },
    { name: "applyRollingUpdate", ready: false, apply: () => applyRollingUpdate(installDir, "token") },
  ];
  afterEach(() => { progress.endUpdateProgress(); _cancelPendingRestartForTest(); vi.useRealTimers(); });

  it.each(installs)("$name ends the bar and holds no restart", async ({ ready, apply }) => {
    if (ready) slot.ready = gitStaged;
    await holdAsSelfEdit();
    progress.beginUpdateProgress("preparing");
    progress.promoteToInstalling();

    expectBusy(await progress.whileInstalling(apply));

    expect(progress.updateProgress(false).mode).toBe("idle");
    const restart = vi.fn();
    vi.useFakeTimers();
    restartWhenIdle({ kind: "app", restart });
    vi.advanceTimersByTime(RESTART_SETTLE_MS);
    expect(restart).toHaveBeenCalledOnce();
  });

  it.each(installs)("$name leaves the bar of a preparation nobody joined", async ({ ready, apply }) => {
    if (ready) slot.ready = gitStaged;
    await holdAsSelfEdit();
    progress.beginUpdateProgress("preparing");
    expectBusy(await apply());
    expect(progress.updateProgress(false).mode).toBe("preparing");
  });

  it("a bar left behind holds no restart by itself", () => {
    progress.beginUpdateProgress("installing");
    expect(runningWork().installing).toBeUndefined();
  });
});

describe("landPreparedUpdate", () => {
  it.each(routes)("refuses while a self-edit holds the lock, and keeps the $route update ready", async ({ staged }) => {
    slot.ready = staged;
    await holdAsSelfEdit();

    expectBusy(await landPreparedUpdate(installDir));

    expectNothingLanded();
    expect(calls.takeReady).not.toHaveBeenCalled();
    expect(calls.discardStaged).not.toHaveBeenCalled();
    expect(slot.ready).toBe(staged);
    await expectSelfEditStillHolds();
  });

  it.each(routes)("lands the ready $route update under the lock, then releases it", async ({ route, staged, land }) => {
    slot.ready = staged;

    const result = await landPreparedUpdate(installDir);

    expect(result).toMatchObject({ ...landedOk, ...(route === "rolling" ? { rolling: true } : {}) });
    expect(land).toHaveBeenCalledExactlyOnceWith(staged, installDir);
    expect(lockTaskWhileLanding).toEqual(["platform update"]);
    expect(await lockHolder()).toBeNull();
  });

  it("reports a landing that throws, discards the update and releases the lock", async () => {
    slot.ready = gitStaged;
    calls.landGit.mockRejectedValue(new Error("disk full"));

    const result = await landPreparedUpdate(installDir);

    expect(result).toMatchObject({ ok: false, detail: expect.stringContaining("disk full") });
    expect(calls.discardStaged).toHaveBeenCalledExactlyOnceWith(gitStaged);
    expect(await lockHolder()).toBeNull();
  });

  it("answers null with nothing ready without asking for the lock", async () => {
    // Held by a self-edit, so asking for it would answer busy instead.
    await holdAsSelfEdit();

    expect(await landPreparedUpdate(installDir)).toBeNull();

    expectNothingLanded();
    await expectSelfEditStillHolds();
  });

  it("discards an update superseded by a newer version, lands nothing and releases the lock", async () => {
    slot.ready = gitStaged;
    calls.newestPublishedCommit.mockResolvedValue(NEWER);

    expect(await landPreparedUpdate(installDir)).toBeNull();

    expect(calls.discardStaged).toHaveBeenCalledExactlyOnceWith(gitStaged);
    expectNothingLanded();
    expect(await lockHolder()).toBeNull();
  });
});

describe.each(entries)("$name", ({ apply, staged, prepare, land, discard }) => {
  it("refuses while a self-edit holds the lock: nothing is prepared or landed", async () => {
    await holdAsSelfEdit();

    expectBusy(await apply(installDir, "token"));

    expect(calls.recoverPendingUpdate).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expectNothingLanded();
    await expectSelfEditStillHolds();
  });

  it("prepares and lands under the lock, then releases it", async () => {
    expect(await apply(installDir, "token")).toMatchObject(landedOk);

    expect(prepare).toHaveBeenCalledOnce();
    expect(land).toHaveBeenCalledOnce();
    expect(land.mock.calls[0].slice(0, 2)).toEqual([staged, installDir]);
    expect(lockTaskWhileLanding).toEqual([expect.stringMatching(/^platform update/)]);
    expect(await lockHolder()).toBeNull();
  });

  it("reports a landing that throws, discards the update and releases the lock", async () => {
    land.mockRejectedValue(new Error("disk full"));

    expect(await apply(installDir, "token")).toMatchObject({ ok: false, detail: expect.stringContaining("disk full") });

    expect(discard).toHaveBeenCalledOnce();
    expect(discard.mock.calls[0][0]).toBe(staged);
    expect(await lockHolder()).toBeNull();
  });
});
