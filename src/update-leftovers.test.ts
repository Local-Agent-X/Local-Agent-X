// An update removes the files the new version no longer has, and only those:
// what the published list names with the bytes it once had, and old build
// output. The real OTAManager runs over an install, a data folder and an
// archive in this file's own temp root.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { OTAManager } from "./ota-update.js";
import { REMOVED_FILES_LIST } from "./update-leftovers.js";

const OLD = "a1".repeat(20);
const NEW = "b2".repeat(20);

type Files = Record<string, string>;
const blob = (content: string) => createHash("sha1").update(`blob ${Buffer.byteLength(content)}\0${content}`).digest("hex");

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function writeTree(dir: string, files: Files): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

/** An install and an update; `removed` maps a path to every content it once had. */
function fixture(installed: Files, update: Files, removed?: Record<string, string[]>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lax-leftovers-")));
  roots.push(root);
  const install = join(root, "install");
  const lax = join(root, "lax");
  writeTree(install, installed);
  const list = removed && { [REMOVED_FILES_LIST]: JSON.stringify({
    schemaVersion: 1, files: Object.fromEntries(Object.entries(removed).map(([path, was]) => [path, was.map(blob)])),
  }) };
  writeTree(join(root, "pkg"), { "src/app.ts": "new app", ...update, ...list });
  execFileSync("tar", ["czf", "rel.tar.gz", "pkg"], { cwd: root });
  const manager = (fault?: (point: string) => void) => new OTAManager("o", "r", lax, fault);
  return {
    install, manager,
    has: (path: string) => existsSync(join(install, path)),
    read: (path: string) => readFileSync(join(install, path), "utf-8"),
    apply: (ota = manager()) => ota.applyUpdate(join(root, "rel.tar.gz"), install, OLD, NEW),
  };
}

describe("an update removes what the new version no longer has", () => {
  it("removes a file deleted upstream, at whichever of its versions the install holds", async () => {
    const f = fixture(
      { "src/app.ts": "old app", "src/gone/engine.ts": "engine v2", "src/gone/older.ts": "older v1" }, {},
      { "src/gone/engine.ts": ["engine v1", "engine v2"], "src/gone/older.ts": ["older v1", "older v2"], "src/never-here.ts": ["x"] },
    );
    await f.apply();
    expect(f.read("src/app.ts")).toBe("new app");
    expect(f.has("src/gone/engine.ts")).toBe(false);
    expect(f.has("src/gone/older.ts")).toBe(false);
  });

  it("keeps a listed file the user changed, and every file the list does not name", async () => {
    const f = fixture(
      { "src/gone.ts": "edited by the user", "notes.txt": "mine", "src/mine.ts": "mine", "Cache/data": "electron" }, {},
      { "src/gone.ts": ["as shipped"] },
    );
    await f.apply();
    expect(f.read("src/gone.ts")).toBe("edited by the user");
    expect([f.read("notes.txt"), f.read("src/mine.ts"), f.read("Cache/data")]).toEqual(["mine", "mine", "electron"]);
  });

  it("never touches workspace, node_modules or a path outside the install, even when listed with matching bytes", async () => {
    const paths = ["workspace/apps/a/index.html", "node_modules/p/index.js", "packages/p/node_modules/q/i.js"];
    const f = fixture(Object.fromEntries(paths.map((path) => [path, "same"])), {}, {
      ...Object.fromEntries(paths.map((path) => [path, ["same"]])),
      "WORKSPACE/apps/a/index.html": ["same"], "../outside.txt": ["same"], "a/../../outside.txt": ["same"],
    });
    writeFileSync(join(f.install, "..", "outside.txt"), "same");
    await f.apply();
    expect(paths.filter(f.has)).toEqual(paths);
    expect(f.has("../outside.txt")).toBe(true);
  });

  it("does not reach through a linked folder", async () => {
    const f = fixture({ "src/app.ts": "old app" }, {}, { "linked/file.ts": ["same"] });
    const elsewhere = join(f.install, "..", "elsewhere");
    writeTree(elsewhere, { "file.ts": "same" });
    symlinkSync(elsewhere, join(f.install, "linked"), "junction");
    await f.apply();
    expect(readFileSync(join(elsewhere, "file.ts"), "utf-8")).toBe("same");
    expect(f.read("src/app.ts")).toBe("new app");
  });

  it("keeps a file the new version has under another capitalization", async () => {
    const f = fixture({ "src/widget.ts": "widget" }, { "src/Widget.ts": "widget" }, { "src/widget.ts": ["widget"] });
    await f.apply();
    expect(f.read("src/Widget.ts")).toBe("widget");
  });

  it.each([
    ["carries no list", undefined],
    ["carries an unreadable list", "{not json"],
    ["carries a list of another shape", JSON.stringify({ files: { "src/gone.ts": "x" } })],
  ])("installs, and removes no source file, when the update %s", async (_name, list) => {
    const f = fixture({ "src/gone.ts": "as shipped" }, list ? { [REMOVED_FILES_LIST]: list } : {});
    await f.apply();
    expect(f.read("src/app.ts")).toBe("new app");
    expect(f.read("src/gone.ts")).toBe("as shipped");
  });

  it("removes old build output, only from a folder the update built", async () => {
    const installed = { "dist/index.js": "old", "dist/protocols/bundled/gone/SKILL.md": "gone", "desktop/dist/old.js": "old" };
    const built = fixture(installed, { "dist/index.js": "new" });
    await built.apply();
    expect(built.has("dist/protocols/bundled/gone/SKILL.md")).toBe(false);
    expect(built.has("desktop/dist/old.js")).toBe(true);

    const unbuilt = fixture(installed, {});
    await unbuilt.apply();
    expect(unbuilt.has("dist/protocols/bundled/gone/SKILL.md")).toBe(true);
  });
});

describe("undoing an update brings back the files it removed", () => {
  const installed: Files = { "src/app.ts": "old app", "src/gone/run.sh": "as shipped", "dist/index.js": "old", "dist/gone.js": "old" };
  const update = { "dist/index.js": "new" };
  const removed = { "src/gone/run.sh": ["as shipped"] };
  const expectOld = (f: ReturnType<typeof fixture>) => {
    for (const [path, content] of Object.entries(installed)) expect(f.read(path)).toBe(content);
  };

  it("when the update fails after removing them, permissions included", async () => {
    const f = fixture(installed, update, removed);
    if (process.platform !== "win32") chmodSync(join(f.install, "src/gone/run.sh"), 0o755);
    let goneAtFailure = false;
    await expect(f.apply(f.manager((point) => {
      if (point !== "after-applied") return;
      goneAtFailure = !f.has("src/gone/run.sh") && !f.has("dist/gone.js");
      throw new Error("stopped");
    }))).rejects.toThrow("rolled back");
    expect(goneAtFailure).toBe(true);
    expectOld(f);
    if (process.platform !== "win32") expect(statSync(join(f.install, "src/gone/run.sh")).mode & 0o777).toBe(0o755);
  });

  it("when a crash stopped it part-way and the next start undoes it", async () => {
    const f = fixture(installed, update, removed);
    await expect(f.apply(f.manager((point) => { if (point === "after-backup") throw new Error("kill"); }))).rejects.toThrow("kill");
    rmSync(join(f.install, "src", "gone"), { recursive: true });
    writeFileSync(join(f.install, "src", "app.ts"), "new app");
    expect(await f.manager().recoverAtBoot(f.install)).toBe("rolled-back");
    expectOld(f);
    expect(readdirSync(join(f.install, "src", "gone"))).toEqual(["run.sh"]);
  });

  it("when a completed update is rolled back", async () => {
    const f = fixture(installed, update, removed);
    await f.apply();
    expect(f.has("src/gone/run.sh")).toBe(false);
    await f.manager().rollbackUpdate(f.install, NEW);
    expectOld(f);
  });
});
