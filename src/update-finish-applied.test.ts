// Finishing an update whose files were all copied: it installs the
// dependencies the update changed, records it, and marks it verified; a real
// dependency failure leaves it for the caller to undo.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { pendingDepsInstall } from "./desktop-contract/deps-install-pending.js";
import { readUpdateHistory } from "./ota-update-state.js";
import { finishAppliedUpdate, packagesWithChangedDeps } from "./update-finish-applied.js";
import type { UpdateRollbackJournal } from "./update-rollback.js";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

const commit = "c".repeat(40);
function journal(paths: string[]): UpdateRollbackJournal {
  return {
    id: "tx-1", targetVersion: commit, previousVersion: "p".repeat(40), startedAt: "2026-12-19T04:10:00.000Z",
    entries: paths.map((path) => ({ path, existed: true, sha256: "0".repeat(64) })),
  } as unknown as UpdateRollbackJournal;
}

function steps() {
  const dir = mkdtempSync(join(tmpdir(), "lax-finish-"));
  dirs.push(dir);
  return {
    dir,
    historyPath: join(dir, "update-history.json"),
    writeInstalledCommit: vi.fn(async () => {}),
    markVerified: vi.fn(async () => {}),
    installDeps: vi.fn(async (_dir: string) => ({ deferred: false })),
  };
}

describe("finishing an applied update", () => {
  it("installs dependencies only for the packages whose manifest or lockfile the update wrote", () => {
    expect(packagesWithChangedDeps(journal(["src/a.ts"]))).toEqual([]);
    expect(packagesWithChangedDeps(journal(["package-lock.json", "src/a.ts"]))).toEqual([""]);
    expect(packagesWithChangedDeps(journal(["desktop\\package.json"]))).toEqual(["desktop"]);
  });

  it("installs, records and verifies, in that order", async () => {
    const s = steps();
    expect(await finishAppliedUpdate("/install", journal(["package.json", join("desktop", "package-lock.json")]), s)).toBe(true);
    expect(s.installDeps.mock.calls.map((c) => c[0])).toEqual(["/install", join("/install", "desktop")]);
    expect(s.writeInstalledCommit).toHaveBeenCalledWith(commit);
    expect(s.markVerified).toHaveBeenCalledWith(commit);
    expect(await readUpdateHistory(s.historyPath)).toMatchObject([{ transactionId: "tx-1", status: "applied", targetVersion: commit }]);
  });

  it("leaves a dependency failure to the caller's undo, recording nothing", async () => {
    const s = steps();
    s.installDeps.mockRejectedValueOnce(new Error("npm ERR! 404"));
    expect(await finishAppliedUpdate("/install", journal(["package.json"]), s)).toBe(false);
    expect(s.writeInstalledCommit).not.toHaveBeenCalled();
    expect(s.markVerified).not.toHaveBeenCalled();
  });

  it("puts the packages it had installed on record when the update is undone after them", async () => {
    const s = steps();
    s.installDeps.mockResolvedValueOnce({ deferred: false }).mockRejectedValueOnce(new Error("npm ERR! 404"));
    mkdirSync(join(s.dir, "desktop"));
    expect(await finishAppliedUpdate(s.dir, journal(["package.json", "desktop/package.json"]), s)).toBe(false);
    expect(pendingDepsInstall(s.dir)).toMatchObject({ detail: "the update was undone" });
  });
});
