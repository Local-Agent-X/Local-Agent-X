// What the updater does with a version that failed its validation, and what it
// says is installed once an update is rolled back. The real OTAManager runs over
// an install folder, a data folder and archives made in this file's own temp
// root; only the validator (the function applyUpdate takes) is a stand-in.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { OTAManager } from "./ota-update.js";
import { UPDATE_ROLLBACK_ANCHOR } from "./update-rollback-state.js";
import { removeTreeRetrying } from "./util/remove-tree.js";

const A = "a1".repeat(20);
const B = "b2".repeat(20);
const OTHER = "c3".repeat(20);

type Files = Record<string, string>;
const ORIGINAL: Files = { "src/app.ts": "ORIGINAL", "same.txt": "unchanged", "install-only.txt": "keep me" };
const VERSION_A: Files = { "src/app.ts": "VERSION A", "same.txt": "unchanged" };
const VERSION_B: Files = { "src/app.ts": "VERSION B", "same.txt": "unchanged", "added-by-b.txt": "new in B" };

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => removeTreeRetrying(root, (reason) => { throw new Error(`could not delete ${root}: ${reason}`); })));
});

function writeTree(dir: string, files: Files): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

/** Every file under `dir` with its exact bytes, by relative path. */
function bytesOf(dir: string): Files {
  const files: Files = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files[relative(dir, path).replace(/\\/g, "/")] = readFileSync(path).toString("base64");
  }
  return files;
}

/** The install's own files, without the updater's rollback record. */
function installedFiles(install: string): Files {
  const files: Files = {};
  for (const [path, bytes] of Object.entries(bytesOf(install))) {
    if (path !== UPDATE_ROLLBACK_ANCHOR) files[path] = Buffer.from(bytes, "base64").toString("utf-8");
  }
  return files;
}

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lax-ota-validation-")));
  roots.push(root);
  const install = join(root, "install");
  const lax = join(root, "lax");
  writeTree(install, ORIGINAL);
  return {
    install,
    lax,
    ota: new OTAManager("o", "r", lax),
    archive(name: string, files: Files): string {
      writeTree(join(root, name), files);
      // Relative names: GNU tar reads the colon of a drive letter as a remote host.
      execFileSync("tar", ["czf", `${name}.tar.gz`, name], { cwd: root });
      return join(root, `${name}.tar.gz`);
    },
    extracts: () => readdirSync(join(lax, "updates")).filter((name) => name.startsWith("extract-")),
  };
}

const passes = async () => ({ ok: true, detail: "all gates passed", depsChanged: false });

describe("OTAManager.applyUpdate: the validator decides whether a version lands", () => {
  async function installedAtA() {
    const f = fixture();
    await f.ota.writeInstalledCommit(A);
    return { ...f, tar: f.archive("version-b", VERSION_B), before: bytesOf(f.install), marker: readFileSync(join(f.lax, "installed-source.json"), "utf-8") };
  }

  async function expectNothingInstalled(f: Awaited<ReturnType<typeof installedAtA>>) {
    expect(bytesOf(f.install)).toEqual(f.before);
    expect(readFileSync(join(f.lax, "installed-source.json"), "utf-8")).toBe(f.marker);
    expect(await f.ota.readInstalledCommit()).toBe(A);
    expect(await f.ota.getHistory()).toEqual([]);
    expect(existsSync(join(f.lax, "update-rollback"))).toBe(false);
    await expect(f.ota.rollbackUpdate(f.install)).rejects.toThrow("No update to roll back");
  }

  it.each([{ depsChanged: false }, { depsChanged: true }])("rejects a version that failed (depsChanged: $depsChanged), with the reason, and leaves the install byte for byte as it was", async ({ depsChanged }) => {
    const f = await installedAtA();
    const detail = "build failed: src/app.ts(1,1): error TS1005";

    const outcome = await f.ota.applyUpdate(f.tar, f.install, A, B, async () => ({ ok: false, detail, depsChanged }))
      .then(() => "reported as installed", (error: Error) => error.message);

    await expectNothingInstalled(f);
    expect(outcome).toBe(`Update rejected — extracted source failed validation: ${detail}`);
    expect(f.extracts()).toEqual([]);
  });

  it("installs a version that passed, after validating the extracted copy of it", async () => {
    const f = await installedAtA();
    const validated: { dir: string; candidate: Files; install: Files }[] = [];

    await expect(f.ota.applyUpdate(f.tar, f.install, A, B, async (dir) => {
      validated.push({ dir, candidate: installedFiles(dir), install: bytesOf(f.install) });
      return { ok: true, detail: "all gates passed", depsChanged: true };
    })).resolves.toEqual({ depsChanged: true });

    expect(validated).toEqual([{ dir: expect.any(String), candidate: VERSION_B, install: f.before }]);
    expect(relative(join(f.lax, "updates"), validated[0].dir)).toMatch(/^extract-\d+$/);
    expect(installedFiles(f.install)).toEqual({ ...ORIGINAL, ...VERSION_B });
    expect(await f.ota.getHistory()).toMatchObject([{ status: "applied", previousVersion: A, targetVersion: B }]);
    expect(f.extracts()).toEqual([]);
  });

  it("installs nothing when the validator itself throws, and the boot sweep leaves no extract behind", async () => {
    const f = await installedAtA();

    await expect(f.ota.applyUpdate(f.tar, f.install, A, B, async () => { throw new Error("probe could not start"); }))
      .rejects.toThrow("probe could not start");

    await expectNothingInstalled(f);
    await f.ota.sweepUpdateLeftovers();
    expect(f.extracts()).toEqual([]);
  });
});

describe("OTAManager.rollbackUpdate: the app says the version it went back to is installed", () => {
  /** Lands `commit` and records it as installed, as update-rolling.ts does. */
  async function update(f: ReturnType<typeof fixture>, tar: string, from: string, commit: string) {
    await f.ota.applyUpdate(tar, f.install, from, commit, passes);
    await f.ota.writeInstalledCommit(commit);
  }

  async function updatedFromAToB() {
    const f = fixture();
    await update(f, f.archive("version-a", VERSION_A), "rolling", A);
    await f.ota.confirmUpdate(A);
    const atA = installedFiles(f.install);
    await update(f, f.archive("version-b", VERSION_B), A, B);
    expect(installedFiles(f.install)).toEqual({ ...ORIGINAL, ...VERSION_B });
    expect(await f.ota.readInstalledCommit()).toBe(B);
    return { ...f, atA };
  }

  it("restores the previous version's files, records its commit and marks only the undone update", async () => {
    const f = await updatedFromAToB();

    await f.ota.rollbackUpdate(f.install, B);

    expect(f.atA).toEqual({ ...ORIGINAL, ...VERSION_A });
    expect(installedFiles(f.install)).toEqual(f.atA);
    expect(await f.ota.readInstalledCommit()).toBe(A);
    expect(await f.ota.getHistory()).toMatchObject([
      { targetVersion: A, status: "applied" },
      { targetVersion: B, previousVersion: A, status: "rolled-back" },
    ]);
  });

  it("records no commit when the version before the update had none on record", async () => {
    const f = fixture();
    // An install with no recorded commit updates from "rolling" (update-rolling.ts).
    await update(f, f.archive("version-b", VERSION_B), "rolling", B);

    await f.ota.rollbackUpdate(f.install, B);

    expect(installedFiles(f.install)).toEqual(ORIGINAL);
    expect(await f.ota.readInstalledCommit()).toBeNull();
    expect(existsSync(join(f.lax, "installed-source.json"))).toBe(false);
  });

  it("refuses a commit that is not the pending update's, and changes nothing", async () => {
    const f = await updatedFromAToB();
    const before = { install: bytesOf(f.install), data: bytesOf(f.lax) };

    await expect(f.ota.rollbackUpdate(f.install, OTHER)).rejects.toThrow("Rollback target does not match the selected update");

    expect({ install: bytesOf(f.install), data: bytesOf(f.lax) }).toEqual(before);
    expect(await f.ota.readInstalledCommit()).toBe(B);
  });

  it("says there is nothing to roll back when no update is pending", async () => {
    const f = fixture();
    await expect(f.ota.rollbackUpdate(f.install)).rejects.toThrow("No update to roll back");
    expect(installedFiles(f.install)).toEqual(ORIGINAL);
  });
});
