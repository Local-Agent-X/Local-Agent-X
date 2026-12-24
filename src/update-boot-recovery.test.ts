// What boot does with an update a crash, a quit or a Relaunch left part-way:
// it tells the splash how far it has got (boot-status.json), finishes an
// update whose files were all copied, undoes one that stopped earlier and
// says so to the retry, and keeps the verified download for that retry.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { bootStatusPath, parseBootStatus, type BootStatus } from "./desktop-contract/boot-status.js";
import { OTAManager } from "./ota-update.js";
import { INTERRUPTED_NOTICE, interruptedUpdateNotice, readInterruptedUpdate } from "./update-interrupted.js";

const roots: string[] = [];
afterEach(() => { vi.unstubAllGlobals(); roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })); });

const previous = "a".repeat(40);
const target = "deadbeefcafebabe0000000000000000feedface";

function release(files = 6) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lax-boot-recovery-")));
  roots.push(root);
  const install = join(root, "install");
  const pkg = join(root, "pkg");
  mkdirSync(join(install, "src"), { recursive: true });
  mkdirSync(join(pkg, "src"), { recursive: true });
  for (let i = 0; i < files; i++) {
    writeFileSync(join(install, "src", `f${i}.ts`), `old ${i}`);
    writeFileSync(join(pkg, "src", `f${i}.ts`), `new ${i}`);
  }
  writeFileSync(join(install, "same.txt"), "unchanged");
  writeFileSync(join(pkg, "same.txt"), "unchanged");
  execFileSync("tar", ["czf", "rel.tar.gz", "pkg"], { cwd: root });
  return { root, install, lax: join(root, "lax"), tar: join(root, "rel.tar.gz") };
}

describe("boot recovery of an interrupted update", () => {
  it("backs up and copies only the files the update changes", async () => {
    const f = release();
    const m = new OTAManager("o", "r", f.lax);
    await m.applyUpdate(f.tar, f.install, previous, target);
    expect(existsSync(join(f.lax, "update-rollback", "artifacts", "src", "f0.ts"))).toBe(true);
    expect(existsSync(join(f.lax, "update-rollback", "artifacts", "same.txt"))).toBe(false);
    const journal = JSON.parse(readFileSync(join(f.lax, "update-rollback", "transaction.json"), "utf-8"));
    expect(journal.entries.map((e: { path: string }) => e.path.replace(/\\/g, "/")).sort()).toEqual(
      Array.from({ length: 6 }, (_, i) => `src/f${i}.ts`).sort(),
    );
  });

  it("writes its progress to boot-status.json while it restores, and removes it after", async () => {
    const f = release();
    const killed = new OTAManager("o", "r", f.lax, (point) => { if (point === "after-backup") throw new Error("kill"); });
    await expect(killed.applyUpdate(f.tar, f.install, previous, target)).rejects.toThrow("kill");
    for (let i = 0; i < 6; i++) writeFileSync(join(f.install, "src", `f${i}.ts`), "half-copied");

    const seen: BootStatus[] = [];
    const boot = new OTAManager("o", "r", f.lax, (point) => {
      if (point.startsWith("after-restore-entry:")) {
        const status = parseBootStatus(JSON.parse(readFileSync(bootStatusPath(f.lax), "utf-8")));
        if (status) seen.push(status);
      }
    });
    expect(await boot.recoverAtBoot(f.install)).toBe("rolled-back");

    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]).toMatchObject({ version: 1, task: "update-rollback", phase: "restoring", total: 6, pid: process.pid });
    expect(existsSync(bootStatusPath(f.lax))).toBe(false);
    for (let i = 0; i < 6; i++) expect(readFileSync(join(f.install, "src", `f${i}.ts`), "utf-8")).toBe(`old ${i}`);
    // The retry says what happened.
    expect(interruptedUpdateNotice(f.lax)).toBe(INTERRUPTED_NOTICE);
  });

  it("finishes an update stopped after every file was copied, and clears the retry notice", async () => {
    const f = release();
    const m = new OTAManager("o", "r", f.lax);
    mkdirSync(f.lax, { recursive: true });
    writeFileSync(join(f.lax, "update-interrupted.json"), JSON.stringify({ targetVersion: target, previousVersion: previous, undoneAt: "x" }));
    await m.applyUpdate(f.tar, f.install, previous, target);
    expect(await new OTAManager("o", "r", f.lax).recoverAtBoot(f.install)).toBe("finished");
    expect(readFileSync(join(f.install, "src", "f0.ts"), "utf-8")).toBe("new 0");
    expect(await m.readInstalledCommit()).toBe(target);
    expect(interruptedUpdateNotice(f.lax)).toBeNull();
  });

  it("undoes an applied update it cannot finish", async () => {
    const f = release();
    const m = new OTAManager("o", "r", f.lax);
    // Not a commit: there is no installed record to finish it with.
    await m.applyUpdate(f.tar, f.install, previous, "not-a-commit");
    expect(await m.recoverPendingUpdate(f.install)).toBe("rolled-back");
    expect(readFileSync(join(f.install, "src", "f0.ts"), "utf-8")).toBe("old 0");
  });
});

/** Throws at one of the transaction's fault points, the way a kill or a failure there stops it. */
const failAt = (stop: string) => (point: string) => { if (point === stop) throw new Error(`stopped ${stop}`); };

describe("the installed-commit record after boot undoes an update", () => {
  const files = (install: string) => Array.from({ length: 6 }, (_, i) => readFileSync(join(install, "src", `f${i}.ts`), "utf-8"));
  const oldFiles = Array.from({ length: 6 }, (_, i) => `old ${i}`);
  const journalLeft = (f: ReturnType<typeof release>) =>
    existsSync(join(f.lax, "update-rollback")) || existsSync(join(f.install, ".lax-update-rollback.json"));

  it("names the version put back, not the update that was interrupted", async () => {
    const f = release();
    const killed = new OTAManager("o", "r", f.lax, failAt("after-backup"));
    await killed.writeInstalledCommit(previous);
    await expect(killed.applyUpdate(f.tar, f.install, previous, target)).rejects.toThrow("stopped after-backup");
    for (let i = 0; i < 3; i++) writeFileSync(join(f.install, "src", `f${i}.ts`), `new ${i}`);

    const boot = new OTAManager("o", "r", f.lax);
    expect(await boot.recoverPendingUpdate(f.install, true)).toBe("rolled-back");
    expect(await boot.readInstalledCommit()).toBe(previous);
    expect(files(f.install)).toEqual(oldFiles);
    expect(readInterruptedUpdate(f.lax)).toMatchObject({ targetVersion: target, previousVersion: previous });
    // It stopped before the update was entered in the history: nothing to mark.
    expect(await boot.getHistory()).toEqual([]);
    expect(journalLeft(f)).toBe(false);

    // The next boot has nothing left to settle.
    const record = readFileSync(join(f.lax, "installed-source.json"), "utf-8");
    expect(await new OTAManager("o", "r", f.lax).recoverPendingUpdate(f.install, true)).toBe("none");
    expect(readFileSync(join(f.lax, "installed-source.json"), "utf-8")).toBe(record);
    expect(files(f.install)).toEqual(oldFiles);
  });

  it("goes back to the previous version when finishing the update had already recorded the new one", async () => {
    const f = release();
    const m = new OTAManager("o", "r", f.lax);
    await m.writeInstalledCommit(previous);
    await m.applyUpdate(f.tar, f.install, previous, target);
    const [applied] = await m.getHistory();
    expect(applied).toMatchObject({ status: "applied", targetVersion: target });

    // The finish records the target, then fails to mark the update verified.
    let recorded: unknown;
    const boot = new OTAManager("o", "r", f.lax, (point) => {
      if (point !== "after-verified") return;
      recorded = JSON.parse(readFileSync(join(f.lax, "installed-source.json"), "utf-8")).commit;
      throw new Error("not verified");
    });
    expect(await boot.recoverPendingUpdate(f.install, true)).toBe("rolled-back");
    expect(recorded).toBe(target);
    expect(await boot.readInstalledCommit()).toBe(previous);
    expect(files(f.install)).toEqual(oldFiles);
    expect(await boot.getHistory()).toEqual([{ ...applied, status: "rolled-back", previousVersion: previous }]);
    expect(journalLeft(f)).toBe(false);
  });

  it("is removed when the version put back has no known commit", async () => {
    const f = release();
    const m = new OTAManager("o", "r", f.lax);
    // What the land step passes for an install with no recorded commit.
    await m.applyUpdate(f.tar, f.install, "rolling", target);
    const boot = new OTAManager("o", "r", f.lax, failAt("after-verified"));
    expect(await boot.recoverPendingUpdate(f.install, true)).toBe("rolled-back");
    expect(await boot.readInstalledCommit()).toBeNull();
    expect(existsSync(join(f.lax, "installed-source.json"))).toBe(false);
    expect(files(f.install)).toEqual(oldFiles);
    expect(readInterruptedUpdate(f.lax)).toMatchObject({ targetVersion: target, previousVersion: "rolling" });
  });

  it("is still corrected when an earlier boot died after restoring the files", async () => {
    const f = release();
    await new OTAManager("o", "r", f.lax).applyUpdate(f.tar, f.install, previous, target);
    const died = new OTAManager("o", "r", f.lax, (point) => { failAt("after-verified")(point); failAt("after-restore")(point); });
    await expect(died.recoverPendingUpdate(f.install, true)).rejects.toThrow("stopped after-restore");
    expect(JSON.parse(readFileSync(join(f.lax, "update-rollback", "transaction.json"), "utf-8")).status).toBe("restored");
    expect(files(f.install)).toEqual(oldFiles);
    expect(await died.readInstalledCommit()).toBe(target);

    const points: string[] = [];
    const boot = new OTAManager("o", "r", f.lax, (point) => { points.push(point); });
    expect(await boot.recoverPendingUpdate(f.install, true)).toBe("rolled-back");
    expect(points).toEqual([]); // no second restore
    expect(await boot.readInstalledCommit()).toBe(previous);
    expect(files(f.install)).toEqual(oldFiles);
    expect(await boot.getHistory()).toMatchObject([{ status: "rolled-back", previousVersion: previous, targetVersion: target }]);
    expect(journalLeft(f)).toBe(false);
  });
});

describe("the verified download of an interrupted update", () => {
  it("survives the boot sweep, unless it is the installed version's or an older one", async () => {
    const f = release();
    const m = new OTAManager("o", "r", f.lax);
    const updates = join(f.lax, "updates");
    mkdirSync(updates, { recursive: true });
    const name = (sha: string) => join(updates, `main-${sha}-verified.tar.gz`);
    const [older, newest, installed] = ["1".repeat(40), "2".repeat(40), "3".repeat(40)];
    for (const sha of [older, newest, installed]) writeFileSync(name(sha), sha);
    utimesSync(name(older), new Date(1_000_000), new Date(1_000_000));
    await m.writeInstalledCommit(installed);
    expect(await m.sweepUpdateLeftovers()).toBe(2);
    expect(existsSync(name(newest))).toBe(true);
    expect(existsSync(name(older))).toBe(false);
    expect(existsSync(name(installed))).toBe(false);
  });

  it("is reused by the retry when it still matches the published checksum", async () => {
    const f = release();
    const m = new OTAManager("o", "r", f.lax);
    const bytes = Buffer.from("verified tarball bytes");
    const sum = createHash("sha256").update(bytes).digest("hex");
    mkdirSync(join(f.lax, "updates"), { recursive: true });
    const kept = join(f.lax, "updates", `main-${target}-verified.tar.gz`);
    writeFileSync(kept, bytes);
    const fetched: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      fetched.push(url);
      return url.endsWith(".sha256") ? new Response(sum) : new Response(bytes);
    }));
    expect(await m.downloadRollingSource(target)).toBe(kept);
    expect(fetched.filter((u) => !u.endsWith(".sha256"))).toEqual([]);

    // Bytes that no longer match are fetched again.
    writeFileSync(kept, "corrupted");
    const before = statSync(kept).size;
    await m.downloadRollingSource(target);
    expect(fetched.filter((u) => !u.endsWith(".sha256"))).toHaveLength(1);
    expect(statSync(kept).size).not.toBe(before);
  });
});
