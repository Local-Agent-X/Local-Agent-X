// The updater's recursive deletes never go through a link. An extracted update
// is linked to the live install's node_modules while it is validated; a delete
// that followed one of those links once wiped a running install. Here the link
// is real, the unlink is made to fail, and every way the updater has of
// deleting that tree must leave it standing with the packages intact.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CAN_CREATE_DIRECTORY_LINK } from "./symlink-capabilities.test-helper.js";

const unlinking = vi.hoisted(() => ({ refused: false }));
// Windows drops a junction with `rmdir`, everything else with unlinkSync.
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    exec: (command: string, options: object, done: (error: Error | null, out: { stdout: string; stderr: string }) => void) => {
      if (unlinking.refused && command.includes("rmdir")) return done(new Error("Access is denied."), { stdout: "", stderr: "" });
      return real.exec(command, options, (error, stdout, stderr) => done(error, { stdout: String(stdout), stderr: String(stderr) }));
    },
  };
});
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const unlinkSync: typeof real.unlinkSync = (path) => {
    if (unlinking.refused) throw new Error("EPERM: operation not permitted, unlink");
    real.unlinkSync(path);
  };
  return { ...real, unlinkSync };
});
vi.mock("./ota-extract.js", () => ({
  extractTarball: async (_tar: string, dir: string) => { writeFileSync(join(dir, "package.json"), "{}"); },
}));

const { removeTreeAroundLinks } = await import("./agency/worktree-junctions.js");
const { OTAManager } = await import("./ota-update.js");
const { rmUpdatePathRetry } = await import("./update-extracted-validation.js");
const { repairStuckUpdateState } = await import("./update-recovery.js");

const COMMIT = "a1".repeat(20);
let root = "";
let lax = "";
let packages = "";

/** Link `at` to the stand-in install's packages, both inside this test's own folder. */
function linkToInstall(at: string): string {
  mkdirSync(join(at, ".."), { recursive: true });
  symlinkSync(packages, at, process.platform === "win32" ? "junction" : "dir");
  expect(realpathSync(at)).toBe(packages);
  expect(packages.startsWith(root + sep)).toBe(true);
  return at;
}

function expectInstallIntact(): void {
  expect(readFileSync(join(packages, "sqlite-vec", "vec0.dll"), "utf-8")).toBe("loaded native module");
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "lax-delete-links-")));
  lax = join(root, "lax");
  packages = join(root, "install", "node_modules");
  mkdirSync(join(packages, "sqlite-vec"), { recursive: true });
  writeFileSync(join(packages, "sqlite-vec", "vec0.dll"), "loaded native module");
  unlinking.refused = false;
});

afterEach(() => {
  unlinking.refused = false;
  expectInstallIntact();
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!CAN_CREATE_DIRECTORY_LINK)("deleting a tree linked to the live install", () => {
  const LINKS = ["node_modules", "desktop/node_modules", "packages/arikernel/node_modules"];

  /** A leftover extract holding a link at each place the updater puts one. */
  function linkedExtract(name = "extract-1"): { dir: string; links: string[] } {
    const dir = join(lax, "updates", name);
    const links = LINKS.map((rel) => linkToInstall(join(dir, rel)));
    writeFileSync(join(dir, "package.json"), "{}");
    return { dir, links };
  }

  const DELETES: Array<[string, (dir: string) => Promise<unknown>]> = [
    ["the shared delete", (dir) => removeTreeAroundLinks(dir, () => {})],
    ["discarding a prepared update", (dir) => new OTAManager("o", "r", lax).discardExtract(dir)],
    ["the boot sweep", () => new OTAManager("o", "r", lax).sweepUpdateLeftovers()],
    ["the validation's clean-up", (dir) => rmUpdatePathRetry(dir, "extract")],
    ["the repair after repeated failures", () => repairStuckUpdateState(lax)],
  ];

  it.each(DELETES)("%s removes the links and the tree, not the packages", async (_what, remove) => {
    const { dir } = linkedExtract();
    await remove(dir);
    expect(existsSync(dir)).toBe(false);
  });

  it.each(DELETES)("%s leaves the tree alone when a link in it will not unlink", async (_what, remove) => {
    const { dir, links } = linkedExtract();
    unlinking.refused = true;
    await remove(dir);
    expect(readdirSync(dir).sort()).toEqual(["desktop", "node_modules", "package.json", "packages"]);
    for (const link of links) expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it("drops a path that is itself a link, and keeps it when it will not unlink", async () => {
    const link = linkToInstall(join(lax, "updates", "extract-2"));
    const reasons: string[] = [];
    unlinking.refused = true;
    expect(await removeTreeAroundLinks(link, (reason) => reasons.push(reason))).toBe(false);
    expect(reasons).toEqual([expect.stringMatching(/link/)]);
    expect(existsSync(link)).toBe(true);

    unlinking.refused = false;
    expect(await removeTreeAroundLinks(link, (reason) => reasons.push(reason))).toBe(true);
    expect(existsSync(link)).toBe(false);
    expect(reasons).toHaveLength(1);
  });

  it("claims only what it cleared: the repair keeps `updates` while a link in it is live", async () => {
    linkedExtract();
    mkdirSync(join(lax, "update-rollback"), { recursive: true });
    unlinking.refused = true;
    expect(await repairStuckUpdateState(lax)).toEqual(["update-rollback"]);
  });

  it.each([
    ["fails", async () => ({ ok: false, detail: "build gate failed", depsChanged: false }), "build gate failed"],
    ["throws", async () => { throw new Error("build blew up"); }, "build blew up"],
  ])("clears an extract whose validation %s, unless a link in it is still live", async (_how, verdict, message) => {
    const ota = new OTAManager("o", "r", lax);
    let extract = "";
    const stage = () => ota.stageExtract(join(root, "main.tar.gz"), COMMIT, async (dir) => {
      extract = dir;
      linkToInstall(join(dir, "node_modules"));
      return verdict();
    });

    await expect(stage()).rejects.toThrow(message);
    expect(existsSync(extract)).toBe(false);

    unlinking.refused = true;
    await expect(stage()).rejects.toThrow(message);
    expect(lstatSync(join(extract, "node_modules")).isSymbolicLink()).toBe(true);
  });
});

describe("the update path's own deletes", () => {
  // The rollback store holds copies of files the updater made itself, and each
  // of its deletes checks the whole path for links first (safePathChain).
  const PATH_GUARDED = ["update-rollback.ts", "update-rollback-prune.ts"];

  it("go through removeTreeAroundLinks, never a recursive rm of their own", () => {
    const sources = readdirSync(import.meta.dirname).filter((f) => /^(?:update|ota)-.*\.ts$/.test(f) && !f.includes(".test"));
    expect(sources).toContain("ota-update.ts");
    const own = sources.filter((f) => /\brm(?:Sync)?\([^;]*recursive:\s*true/.test(readFileSync(join(import.meta.dirname, f), "utf-8")));
    expect(own.sort()).toEqual([...PATH_GUARDED].sort());
  });
});
