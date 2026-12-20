// Undoing an interrupted update must survive being interrupted itself. A
// 27,293-file restore killed at about 19,000 files began again from the first
// file on every boot, behind a splash that offered Repair, which killed it
// again. These pin the checkpoints, what a resumed restore re-checks, and the
// progress a restore and a backup report.
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { CAN_CREATE_DIRECTORY_LINK } from "./symlink-capabilities.test-helper.js";
import { UpdateRollbackTransaction } from "./update-rollback.js";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

const FILES = 24;
const target = "b".repeat(40);

async function interruptedUpdate() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lax-rollback-resume-")));
  roots.push(root);
  const install = join(root, "install");
  const state = join(root, "state");
  mkdirSync(join(install, "src"), { recursive: true });
  const paths: string[] = [];
  for (let i = 0; i < FILES; i++) {
    const path = join("src", `f${String(i).padStart(2, "0")}.ts`);
    writeFileSync(join(install, path), `old ${i}`);
    paths.push(path);
  }
  const backups: Array<[number, number]> = [];
  await new UpdateRollbackTransaction(state).begin(install, "a".repeat(40), target, paths, (done, total) => backups.push([done, total]));
  for (const path of paths) writeFileSync(join(install, path), "new");
  return { install, state, paths, backups };
}

describe("a restore that is killed part-way", () => {
  it("resumes from its last checkpoint instead of from the first file", async () => {
    const f = await interruptedUpdate();
    let restoredBeforeKill = 0;
    const killed = new UpdateRollbackTransaction(f.state, (point) => {
      if (point.startsWith("after-restore-entry:") && ++restoredBeforeKill === 12) throw new Error("killed by Repair");
    }, { every: 5 });
    await expect(killed.restore(f.install, target, "interrupted update transaction")).rejects.toThrow("killed by Repair");
    // Files in flight when the kill came may finish, and checkpoint, after it.
    const saved = (await new UpdateRollbackTransaction(f.state).read(f.install))!.restoreComplete!.length;
    expect(saved).toBeGreaterThanOrEqual(10);
    expect(saved).toBeLessThan(FILES);

    const rewritten: string[] = [];
    const verified: number[] = [];
    const resumed = new UpdateRollbackTransaction(f.state, (point) => {
      if (point.startsWith("after-restore-entry:")) rewritten.push(point);
    }, { every: 5 });
    const done = await resumed.restore(f.install, target, "interrupted update transaction", (phase, _n, total) => {
      if (phase === "verifying") verified.push(total);
    });

    expect(done.status).toBe("restored");
    // The checkpointed files are neither rewritten nor their backups re-hashed.
    expect(rewritten).toHaveLength(FILES - saved);
    expect(verified[0]).toBe(FILES - saved);
    for (let i = 0; i < FILES; i++) expect(readFileSync(join(f.install, f.paths[i]), "utf-8")).toBe(`old ${i}`);
  });

  it("restores again a checkpointed file whose bytes changed after the checkpoint", async () => {
    const f = await interruptedUpdate();
    let n = 0;
    const killed = new UpdateRollbackTransaction(f.state, (point) => {
      if (point.startsWith("after-restore-entry:") && ++n === 6) throw new Error("kill");
    }, { every: 5 });
    await expect(killed.restore(f.install, target, "r")).rejects.toThrow("kill");
    const saved = (await new UpdateRollbackTransaction(f.state).read(f.install))!.restoreComplete!;
    writeFileSync(join(f.install, saved[0]), "changed again");
    await new UpdateRollbackTransaction(f.state).restore(f.install, target, "r");
    expect(readFileSync(join(f.install, saved[0]), "utf-8")).toMatch(/^old \d+$/);
  });

  it("reports verifying, then restoring, with counts that reach the totals", async () => {
    const f = await interruptedUpdate();
    const seen: Array<[string, number, number]> = [];
    await new UpdateRollbackTransaction(f.state).restore(f.install, target, "r", (phase, done, total) => seen.push([phase, done, total]));
    expect(seen[0]).toEqual(["verifying", 0, FILES]);
    expect(seen).toContainEqual(["verifying", FILES, FILES]);
    expect(seen.at(-1)).toEqual(["restoring", FILES, FILES]);
  });
});

describe("a backup", () => {
  it("reports how many of the files it saved", async () => {
    const f = await interruptedUpdate();
    expect(f.backups[0]).toEqual([0, FILES]);
    expect(f.backups.at(-1)).toEqual([FILES, FILES]);
  });

  it("killed part-way is undone without touching a file", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lax-backup-kill-")));
    roots.push(root);
    const install = join(root, "install");
    const state = join(root, "state");
    mkdirSync(join(install, "src"), { recursive: true });
    const paths = ["a", "b", "c"].map((name) => { writeFileSync(join(install, "src", name), name); return join("src", name); });
    const killed = new UpdateRollbackTransaction(state, (point) => { if (point === `after-backup-entry:${paths[1]}`) throw new Error("kill"); });
    await expect(killed.begin(install, "a".repeat(40), target, paths)).rejects.toThrow("kill");
    let restored = 0;
    const undo = new UpdateRollbackTransaction(state, (point) => { if (point.startsWith("after-restore-entry:")) restored++; });
    expect((await undo.restore(install, target, "interrupted backup")).status).toBe("restored");
    expect(restored).toBe(0);
    expect(readFileSync(join(install, "src", "b"), "utf-8")).toBe("b");
  });
});

describe("several files at a time", () => {
  it("restores the same bytes with one worker or many, and checkpoints never overlap", async () => {
    for (const workers of [1, 16]) {
      const f = await interruptedUpdate();
      let writing = 0;
      let overlapped = false;
      const tx = new UpdateRollbackTransaction(f.state, (point) => {
        if (point === "after-restore-checkpoint") { if (writing++ > 0) overlapped = true; writing--; }
      }, { every: 3, workers });
      expect((await tx.restore(f.install, target, "r")).status).toBe("restored");
      expect(overlapped).toBe(false);
      for (let i = 0; i < FILES; i++) expect(readFileSync(join(f.install, f.paths[i]), "utf-8")).toBe(`old ${i}`);
    }
  });
});

// One file at a time: Windows refuses to rename a folder another file in
// flight holds open, and what is under test is the check before each file.
describe.skipIf(!CAN_CREATE_DIRECTORY_LINK)("a link swapped in between two files", () => {
  const linkType = process.platform === "win32" ? "junction" : "dir";

  it("stops the backup before it writes through the link", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lax-swap-backup-")));
    roots.push(root);
    const install = join(root, "install");
    const outside = join(root, "outside");
    mkdirSync(join(install, "src"), { recursive: true });
    mkdirSync(join(outside), { recursive: true });
    const paths = Array.from({ length: 40 }, (_, i) => { const p = join("src", `f${i}.ts`); writeFileSync(join(install, p), `old ${i}`); return p; });
    let swapped = false;
    const tx = new UpdateRollbackTransaction(join(root, "state"), (point) => {
      if (point.startsWith("after-backup-entry:") && !swapped) {
        swapped = true;
        // The backup folder's own src, swapped for a link to a folder outside.
        const backupSrc = join(root, "state", "update-rollback", "artifacts", "src");
        renameSync(backupSrc, `${backupSrc}-moved`);
        symlinkSync(outside, backupSrc, linkType);
      }
    }, { workers: 1 });
    await expect(tx.begin(install, "a".repeat(40), target, paths)).rejects.toThrow(/linked|escaped/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("stops the restore before it writes through the link", async () => {
    const f = await interruptedUpdate();
    const outside = join(f.install, "..", "outside-restore");
    mkdirSync(outside);
    let swapped = false;
    const tx = new UpdateRollbackTransaction(f.state, (point) => {
      if (point.startsWith("after-restore-entry:") && !swapped) {
        swapped = true;
        renameSync(join(f.install, "src"), join(f.install, "src-moved"));
        symlinkSync(outside, join(f.install, "src"), linkType);
      }
    }, { workers: 1 });
    await expect(tx.restore(f.install, target, "r")).rejects.toThrow(/linked|escaped/);
    expect(readdirSync(outside)).toEqual([]);
  });
});
