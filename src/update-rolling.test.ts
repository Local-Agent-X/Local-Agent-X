// Landing a downloaded update whose dependency install fails: the files go
// back, and any package folder the update had already installed for is on
// record, since its packages are now ahead of the restored lockfile. The
// updater and npm are stood in; the record is the real one.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { pendingDepsInstall } from "./desktop-contract/deps-install-pending.js";
import type { StagedRollingUpdate } from "./update-staging.js";

const npm = vi.hoisted(() => vi.fn());
vi.mock("./self-edit/sandbox-gates.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./self-edit/sandbox-gates.js")>()), runNpmAt: npm,
}));

const { landRollingUpdate } = await import("./update-rolling.js");

const BASE = "a".repeat(40);
const gate = { ok: true, skipped: false, durationMs: 0, detail: "" };
const staged: StagedRollingUpdate = {
  route: "rolling", base: BASE, target: "b".repeat(40), upstream: "b".repeat(40), preparedAt: 0,
  gates: { deps: gate, build: gate, bind: gate, smoke: gate }, depsChanged: true, desktopDepsChanged: true,
  extractDir: "no-such-extract", version: "main-x",
};
const installed = { ok: true, durationMs: 1, stdout: "", stderr: "" };

let install = "";
const ota = {
  readInstalledCommit: vi.fn(), landExtract: vi.fn(), writeInstalledCommit: vi.fn(), confirmUpdate: vi.fn(), rollbackUpdate: vi.fn(),
};
const land = () => landRollingUpdate(staged, install, ota as unknown as Parameters<typeof landRollingUpdate>[2]);

beforeEach(() => {
  install = mkdtempSync(join(tmpdir(), "lax-land-rolling-"));
  mkdirSync(join(install, "desktop"));
  for (const fn of Object.values(ota)) fn.mockReset();
  ota.readInstalledCommit.mockResolvedValue(BASE);
  npm.mockReset().mockResolvedValue(installed);
});
afterEach(() => { rmSync(install, { recursive: true, force: true }); });

it("owes nothing once both installs succeeded", async () => {
  expect(await land()).toMatchObject({ ok: true });
  expect(npm.mock.calls.map((c) => c[0])).toEqual([install, join(install, "desktop")]);
  expect(pendingDepsInstall(install)).toBeNull();
  expect(pendingDepsInstall(join(install, "desktop"))).toBeNull();
});

it("undoes the update when the desktop install fails, and owes both folders an install", async () => {
  npm.mockResolvedValueOnce(installed).mockResolvedValueOnce({ ...installed, ok: false, stderr: "npm error code E404" });
  await expect(land()).rejects.toThrow(/rolled back.*E404/s);
  expect(ota.rollbackUpdate).toHaveBeenCalledExactlyOnceWith(install, staged.target);
  expect(ota.writeInstalledCommit).not.toHaveBeenCalled();
  expect(pendingDepsInstall(install)).toMatchObject({ detail: "the update was undone" });
  expect(pendingDepsInstall(join(install, "desktop"))).not.toBeNull();
});
