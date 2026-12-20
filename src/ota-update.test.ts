/**
 * OTAManager — rolling-channel commit marker.
 *
 * Tarball installs have no git, so the rolling updater records the commit it
 * last applied and compares it to remote main HEAD. These cover the persisted
 * marker (the new state the non-git update path reads/writes). The network
 * (checkMainCommit/downloadMainTarball) and filesystem extract (applyUpdate)
 * are integration-level and exercised live, not here.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync, existsSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, lstatSync, statSync, utimesSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OTAManager, assertSha256 } from "./ota-update.js";
import { readUpdateHealth, recordUpdateFailure } from "./update-recovery.js";
import { resolveTarBinaries } from "./ota-extract.js";
import { dependencyFileDiffers } from "./update-extracted-validation.js";
import { createHash } from "node:crypto";
import { CAN_CREATE_FILE_SYMLINK } from "./symlink-capabilities.test-helper.js";

describe("resolveTarBinaries — extract must not depend on the inherited PATH", () => {
  // Field failure (Win11): the installed app inherited a PATH without
  // System32, so bare `tar` AND the old `powershell -Command tar …` fallback
  // (same PATH) both died with CommandNotFound and the update aborted. The
  // fix pins the first candidate to the absolute System32 bsdtar.
  it("puts absolute %SystemRoot%\\System32\\tar.exe first on Windows", () => {
    if (process.platform !== "win32") return;
    const sysTar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
    if (!existsSync(sysTar)) return; // pre-17063 host — nothing to pin
    expect(resolveTarBinaries()[0]).toBe(sysTar);
  });

  it("always ends with PATH `tar` as the final fallback", () => {
    const bins = resolveTarBinaries();
    expect(bins[bins.length - 1]).toBe("tar");
  });

  it("never emits a powershell candidate (it resolves through the same PATH)", () => {
    expect(resolveTarBinaries().some(b => /powershell/i.test(b))).toBe(false);
  });
});

describe("assertSha256 — rolling-channel bytes-level verify (round-8)", () => {
  const bytes = Buffer.from("synthetic source tarball bytes");
  const good = createHash("sha256").update(bytes).digest("hex");

  it("passes when the digest matches", () => {
    expect(() => assertSha256(bytes, good)).not.toThrow();
  });

  it("tolerates the `<hash>  filename` sha256sum shape", () => {
    expect(() => assertSha256(bytes, `${good}  lax-source-abc.tar.gz`)).not.toThrow();
  });

  it("throws on a mismatched digest (tampered bytes)", () => {
    expect(() => assertSha256(Buffer.from("tampered"), good)).toThrow(/checksum mismatch/);
  });

  it("throws on a malformed/empty published checksum (fails closed)", () => {
    expect(() => assertSha256(bytes, "not-a-hash")).toThrow(/malformed/);
    expect(() => assertSha256(bytes, "")).toThrow(/malformed/);
  });
});

describe("dependencyFileDiffers — packaging metadata is not a dependency change", () => {
  it("ignores only the app version fields rewritten by packaged installs", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lax-deps-diff-")));
    const installed = join(root, "installed.json");
    const candidate = join(root, "candidate.json");
    writeFileSync(installed, JSON.stringify({ version: "0.5.10", packages: { "": { version: "0.5.10", dependencies: { electron: "43.2.0" } }, "node_modules/electron": { version: "43.2.0" } } }));
    writeFileSync(candidate, JSON.stringify({ version: "0.5.3", packages: { "": { version: "0.5.3", dependencies: { electron: "43.2.0" } }, "node_modules/electron": { version: "43.2.0" } } }));

    expect(dependencyFileDiffers(candidate, installed)).toBe(false);

    rmSync(root, { recursive: true, force: true });
  });

  it("still detects a real dependency version change", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lax-deps-diff-")));
    const installed = join(root, "installed.json");
    const candidate = join(root, "candidate.json");
    writeFileSync(installed, JSON.stringify({ version: "0.5.10", packages: { "": { version: "0.5.10" }, "node_modules/electron": { version: "43.2.0" } } }));
    writeFileSync(candidate, JSON.stringify({ version: "0.5.11", packages: { "": { version: "0.5.11" }, "node_modules/electron": { version: "44.0.0" } } }));

    expect(dependencyFileDiffers(candidate, installed)).toBe(true);

    rmSync(root, { recursive: true, force: true });
  });
});

let laxDir: string;
let ota: OTAManager;

beforeEach(() => {
  laxDir = realpathSync(mkdtempSync(join(tmpdir(), "lax-ota-")));
  ota = new OTAManager("Local-Agent-X", "Local-Agent-X", laxDir);
});

afterEach(() => {
  try { rmSync(laxDir, { recursive: true, force: true }); } catch {}
});

describe("OTAManager — installed commit marker", () => {
  it("returns null when no commit has been recorded", async () => {
    expect(await ota.readInstalledCommit()).toBeNull();
  });

  it("round-trips the recorded commit", async () => {
    const sha = "a1b2c3d4e5f600000000000000000000deadbeef";
    await ota.writeInstalledCommit(sha);
    expect(await ota.readInstalledCommit()).toBe(sha);
    expect(existsSync(join(laxDir, "installed-source.json"))).toBe(true);
  });

  it("overwrites a prior commit on the next apply", async () => {
    await ota.writeInstalledCommit("oldcommit");
    await ota.writeInstalledCommit("newcommit");
    expect(await ota.readInstalledCommit()).toBe("newcommit");
  });

  it("returns null for a corrupt marker rather than throwing", async () => {
    writeFileSync(join(laxDir, "installed-source.json"), "{not json", "utf-8");
    expect(await ota.readInstalledCommit()).toBeNull();
  });
});

describe("OTAManager — boot sweep of update leftovers", () => {
  it("removes the installed version's archive and leftover extract folders, and nothing else", async () => {
    const updates = join(laxDir, "updates");
    const archive = join(updates, `main-${"ab".repeat(20)}-verified.tar.gz`);
    mkdirSync(updates, { recursive: true });
    await ota.writeInstalledCommit("ab".repeat(20));
    const extract = join(updates, "extract-1784093949601");
    mkdirSync(join(extract, "src"), { recursive: true });
    writeFileSync(join(extract, "src", "index.ts"), "export {};\n");
    writeFileSync(archive, "bytes");
    const unknown = join(updates, "notes.txt");
    writeFileSync(unknown, "not the updater's");

    expect(await ota.sweepUpdateLeftovers()).toBe(2);
    expect(existsSync(archive)).toBe(false);
    expect(existsSync(extract)).toBe(false);
    expect(existsSync(unknown)).toBe(true);
  });

  it("is a no-op when nothing was ever downloaded", async () => {
    expect(await ota.sweepUpdateLeftovers()).toBe(0);
  });

  it("runs at boot, beside the recovery of an interrupted update", async () => {
    const extract = join(laxDir, "updates", "extract-1788646865433");
    mkdirSync(extract, { recursive: true });
    const installDir = mkdtempSync(join(tmpdir(), "lax-ota-install-"));
    try {
      await ota.recoverAtBoot(installDir);
      await vi.waitFor(() => expect(existsSync(extract)).toBe(false));
    } finally {
      rmSync(installDir, { recursive: true, force: true });
    }
  });
});

describe("OTAManager — applyUpdate is userData-safe", () => {
  it("removes a published commit marker when first-install verification rolls back", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lax-ota-first-rollback-")));
    const installDir = join(root, "install");
    const pkgDir = join(root, "pkg");
    mkdirSync(join(installDir, "src"), { recursive: true });
    mkdirSync(join(pkgDir, "src"), { recursive: true });
    writeFileSync(join(installDir, "src", "app.ts"), "OLD");
    writeFileSync(join(pkgDir, "src", "app.ts"), "NEW");
    execFileSync("tar", ["czf", "rel.tar.gz", "pkg"], { cwd: root });
    const target = "deadbeefcafebabe0000000000000000feedface";
    const manager = new OTAManager("o", "r", join(root, "lax"));

    await manager.applyUpdate(join(root, "rel.tar.gz"), installDir, "rolling", target);
    await manager.writeInstalledCommit(target);
    await manager.rollbackUpdate(installDir, target);

    expect(readFileSync(join(installDir, "src", "app.ts"), "utf-8")).toBe("OLD");
    expect(await manager.readInstalledCommit()).toBeNull();
    expect(await manager.getHistory()).toMatchObject([{ status: "rolled-back" }]);
    rmSync(root, { recursive: true, force: true });
  });

  it("applies the update, backs up only overlapping source, and preserves install-only files", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lax-ota-apply-")));
    const installDir = join(root, "install");
    const pkgDir = join(root, "pkg");
    mkdirSync(join(installDir, "src"), { recursive: true });
    mkdirSync(join(pkgDir, "src"), { recursive: true });

    // Install state: an overlapping source file and an install-only file.
    writeFileSync(join(installDir, "src", "app.ts"), "OLD");
    writeFileSync(join(installDir, "keep.marker"), "keep me");

    // Release payload (a single top dir so --strip-components=1 lands clean).
    writeFileSync(join(pkgDir, "src", "app.ts"), "NEW");
    writeFileSync(join(pkgDir, "added.txt"), "added");
    const tarPath = join(root, "rel.tar.gz");
    // Run from `root` with relative paths so no Windows drive-letter (`C:\…`)
    // reaches tar — GNU tar reads the colon in `czf C:\…` as a remote rsh host
    // ("Cannot connect to C:"). Relative names work for GNU tar and bsdtar alike.
    execFileSync("tar", ["czf", "rel.tar.gz", "pkg"], { cwd: root });

    const previous = "a".repeat(40);
    const target = "deadbeefcafebabe0000000000000000feedface";
    const m = new OTAManager("o", "r", join(root, "lax"));
    await expect(
      m.applyUpdate(tarPath, installDir, previous, target)
    ).resolves.toEqual({ depsChanged: false });

    // Update applied.
    expect(readFileSync(join(installDir, "src", "app.ts"), "utf-8")).toBe("NEW");
    expect(readFileSync(join(installDir, "added.txt"), "utf-8")).toBe("added");
    // Install-only files survived untouched.
    expect(readFileSync(join(installDir, "keep.marker"), "utf-8")).toBe("keep me");

    // Backup holds the OLD overlapping source only — not the install-only file.
    const backupDir = join(root, "lax", "update-rollback", "artifacts");
    expect(readFileSync(join(backupDir, "src", "app.ts"), "utf-8")).toBe("OLD");
    expect(existsSync(join(backupDir, "keep.marker"))).toBe(false);

    // A stop after every file was copied, before verification, finishes the
    // update at boot: those files were built and test-booted before they
    // landed, and undoing them rewrote the whole install for minutes.
    expect(await m.recoverPendingUpdate(installDir)).toBe("finished");
    expect(readFileSync(join(installDir, "src", "app.ts"), "utf-8")).toBe("NEW");
    expect(existsSync(join(installDir, "added.txt"))).toBe(true);
    expect(await m.readInstalledCommit()).toBe(target);
    expect(await m.getHistory()).toMatchObject([{ transactionId: expect.any(String), status: "applied" }]);
    expect(existsSync(join(installDir, ".lax-update-rollback.json"))).toBe(false);
    expect(existsSync(join(root, "lax", "update-rollback"))).toBe(false);

    rmSync(root, { recursive: true, force: true });
  });

  // 539c3b99 (2026-12): the update stopped between its copy and its confirm,
  // and the error an earlier attempt left ("terminated") stayed on record
  // after the update was finished at the next boot.
  it("an update killed between copy and confirm ends verified at the next boot, with no error on record", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lax-ota-killed-")));
    const installDir = join(root, "install");
    const pkgDir = join(root, "pkg");
    mkdirSync(join(installDir, "src"), { recursive: true });
    mkdirSync(join(pkgDir, "src"), { recursive: true });
    writeFileSync(join(installDir, "src", "app.ts"), "OLD");
    writeFileSync(join(pkgDir, "src", "app.ts"), "NEW");
    execFileSync("tar", ["czf", "rel.tar.gz", "pkg"], { cwd: root });
    const lax = join(root, "lax");
    const target = "539c3b99" + "0".repeat(32);
    const m = new OTAManager("o", "r", lax);
    await m.init();
    recordUpdateFailure(lax, "terminated");

    await m.applyUpdate(join(root, "rel.tar.gz"), installDir, "a".repeat(40), target);
    // The process dies here: no confirmUpdate. The next boot:
    const booted = new OTAManager("o", "r", lax);
    expect(await booted.recoverPendingUpdate(installDir, true)).toBe("finished");
    expect(await booted.readInstalledCommit()).toBe(target);
    expect(readFileSync(join(installDir, "src", "app.ts"), "utf-8")).toBe("NEW");
    expect(existsSync(join(lax, "update-rollback"))).toBe(false);
    expect(readUpdateHealth(lax)).toEqual({ consecutiveFailures: 0, repairAttempted: false });
    rmSync(root, { recursive: true, force: true });
  });

  it("a boot that finds the update already verified clears an earlier attempt's error", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lax-ota-verified-")));
    const installDir = join(root, "install");
    const pkgDir = join(root, "pkg");
    mkdirSync(join(installDir, "src"), { recursive: true });
    mkdirSync(join(pkgDir, "src"), { recursive: true });
    writeFileSync(join(installDir, "src", "app.ts"), "OLD");
    writeFileSync(join(pkgDir, "src", "app.ts"), "NEW");
    execFileSync("tar", ["czf", "rel.tar.gz", "pkg"], { cwd: root });
    const lax = join(root, "lax");
    const target = "deadbeefcafebabe0000000000000000feedface";
    const m = new OTAManager("o", "r", lax);
    await m.applyUpdate(join(root, "rel.tar.gz"), installDir, "rolling", target);
    recordUpdateFailure(lax, "terminated");
    await m.confirmUpdate(target);
    expect(await m.recoverPendingUpdate(installDir)).toBe("none");
    expect(readUpdateHealth(lax).lastError).toBeUndefined();
    rmSync(root, { recursive: true, force: true });
  });

  it("refreshes server and desktop build mtimes after copying validated OTA output", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lax-ota-fresh-dist-")));
    const installDir = join(root, "install");
    const pkgDir = join(root, "pkg");
    mkdirSync(installDir, { recursive: true });
    for (const path of [
      join(pkgDir, "dist"),
      join(pkgDir, "src"),
      join(pkgDir, "desktop", "dist"),
      join(pkgDir, "desktop", "src"),
    ]) mkdirSync(path, { recursive: true });
    writeFileSync(join(pkgDir, "dist", "index.js"), "server build");
    writeFileSync(join(pkgDir, "src", "index.ts"), "server source");
    writeFileSync(join(pkgDir, "desktop", "dist", "main.js"), "desktop build");
    writeFileSync(join(pkgDir, "desktop", "src", "main.ts"), "desktop source");
    execFileSync("tar", ["czf", "rel.tar.gz", "pkg"], { cwd: root });

    const manager = new OTAManager("o", "r", join(root, "lax"));
    await manager.applyUpdate(
      join(root, "rel.tar.gz"), installDir, "v0",
      "deadbeefcafebabe0000000000000000feedface",
    );

    expect(statSync(join(installDir, "dist", "index.js")).mtimeMs)
      .toBeGreaterThanOrEqual(statSync(join(installDir, "src", "index.ts")).mtimeMs);
    expect(statSync(join(installDir, "desktop", "dist", "main.js")).mtimeMs)
      .toBeGreaterThanOrEqual(statSync(join(installDir, "desktop", "src", "main.ts")).mtimeMs);
    rmSync(root, { recursive: true, force: true });
  });

  it("prunes old superseded archives only on a boot after a verified update, never after a rollback", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lax-ota-prune-")));
    const installDir = join(root, "install");
    const pkgDir = join(root, "pkg");
    mkdirSync(join(installDir, "src"), { recursive: true });
    mkdirSync(join(pkgDir, "src"), { recursive: true });
    writeFileSync(join(installDir, "src", "app.ts"), "OLD");
    writeFileSync(join(pkgDir, "src", "app.ts"), "NEW");
    execFileSync("tar", ["czf", "rel.tar.gz", "pkg"], { cwd: root });
    const lax = join(root, "lax");
    const target = "deadbeefcafebabe0000000000000000feedface";
    const m = new OTAManager("o", "r", lax);
    const DAY = 24 * 60 * 60 * 1000;
    const archives = { ancient: 400, old: 100, fresh: 1 };
    for (const [tag, ageDays] of Object.entries(archives)) {
      const dir = join(lax, "update-rollback-superseded", tag);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "transaction.json"), "{}");
      const at = new Date(Date.now() - ageDays * DAY);
      utimesSync(dir, at, at);
    }
    const kept = () => Object.keys(archives).filter((tag) => existsSync(join(lax, "update-rollback-superseded", tag))).sort();

    // An update stopped before its files were all copied is rolled back at
    // boot: not known good, nothing pruned.
    const killed = new OTAManager("o", "r", lax, (point) => { if (point === "after-backup") throw new Error("kill"); });
    await expect(killed.applyUpdate(join(root, "rel.tar.gz"), installDir, "rolling", target)).rejects.toThrow("kill");
    writeFileSync(join(installDir, "src", "app.ts"), "HALF-COPIED");
    expect(await m.recoverPendingUpdate(installDir)).toBe("rolled-back");
    expect(readFileSync(join(installDir, "src", "app.ts"), "utf-8")).toBe("OLD");
    expect(kept()).toEqual(["ancient", "fresh", "old"]);

    // A verified update: the next boot clears its journal and prunes, keeping the newest two.
    await m.applyUpdate(join(root, "rel.tar.gz"), installDir, "rolling", target);
    await m.confirmUpdate(target);
    await m.recoverPendingUpdate(installDir);
    expect(readFileSync(join(installDir, "src", "app.ts"), "utf-8")).toBe("NEW");
    expect(existsSync(join(lax, "update-rollback"))).toBe(false);
    expect(kept()).toEqual(["fresh", "old"]);
    rmSync(root, { recursive: true, force: true });
  });

  it.skipIf(!CAN_CREATE_FILE_SYMLINK)("ignores broken install-only symlinks during apply", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lax-ota-symlink-")));
    const installDir = join(root, "install");
    const pkgDir = join(root, "pkg");
    mkdirSync(join(installDir, "src"), { recursive: true });
    mkdirSync(join(pkgDir, "src"), { recursive: true });
    writeFileSync(join(installDir, "src", "app.ts"), "OLD");
    writeFileSync(join(pkgDir, "src", "app.ts"), "NEW");
    symlinkSync(join(root, "missing-target"), join(installDir, "SingletonLock"));
    execFileSync("tar", ["czf", "rel.tar.gz", "pkg"], { cwd: root });

    const m = new OTAManager("o", "r", join(root, "lax"));
    await expect(
      m.applyUpdate(join(root, "rel.tar.gz"), installDir, "v0", "deadbeefcafebabe0000000000000000feedface")
    ).resolves.toEqual({ depsChanged: false });

    expect(lstatSync(join(installDir, "SingletonLock")).isSymbolicLink()).toBe(true);
    const backupDir = join(root, "lax", "update-rollback", "artifacts");
    expect(existsSync(join(backupDir, "SingletonLock"))).toBe(false);
    rmSync(root, { recursive: true, force: true });
  });

  it("never copies node_modules over the install (loaded native modules stay put)", async () => {
    // Reproduces the EBUSY: a tarball that still carries node_modules (the
    // stuck-junction case) must not overwrite the install's deps — those
    // include native .node modules the running process holds loaded, which
    // Windows refuses to replace in place.
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lax-ota-nm-")));
    const installDir = join(root, "install");
    const pkgDir = join(root, "pkg");
    mkdirSync(join(installDir, "node_modules", "dep"), { recursive: true });
    mkdirSync(join(pkgDir, "node_modules", "dep"), { recursive: true });
    mkdirSync(join(pkgDir, "src"), { recursive: true });

    writeFileSync(join(installDir, "node_modules", "dep", "native.node"), "INSTALLED");
    writeFileSync(join(pkgDir, "node_modules", "dep", "native.node"), "FROM-TARBALL");
    writeFileSync(join(pkgDir, "src", "app.ts"), "NEW");
    const tarPath = join(root, "rel.tar.gz");
    // Run from `root` with relative paths so no Windows drive-letter (`C:\…`)
    // reaches tar — GNU tar reads the colon in `czf C:\…` as a remote rsh host
    // ("Cannot connect to C:"). Relative names work for GNU tar and bsdtar alike.
    execFileSync("tar", ["czf", "rel.tar.gz", "pkg"], { cwd: root });

    const m = new OTAManager("o", "r", join(root, "lax"));
    await m.applyUpdate(tarPath, installDir, "v0", "deadbeefcafebabe0000000000000000feedface");

    // Source applied; node_modules left exactly as installed (not overwritten).
    expect(readFileSync(join(installDir, "src", "app.ts"), "utf-8")).toBe("NEW");
    expect(readFileSync(join(installDir, "node_modules", "dep", "native.node"), "utf-8")).toBe("INSTALLED");

    rmSync(root, { recursive: true, force: true });
  });
});

describe("OTAManager — rolling-channel integrity gate (R4-06)", () => {
  // applyUpdate is the single chokepoint that runs `tar xzf` + copyDirectory
  // over the live install dir. These assert no code path reaches that extract
  // without bytes bound to a resolved commit, and that the download is pinned
  // to the immutable per-commit archive rather than the mutable branch ref.

  it("applyUpdate REFUSES to extract bytes not bound to a resolved commit", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lax-ota-gate-")));
    const installDir = join(root, "install");
    const pkgDir = join(root, "pkg");
    mkdirSync(join(installDir, "src"), { recursive: true });
    mkdirSync(join(pkgDir, "src"), { recursive: true });
    writeFileSync(join(installDir, "src", "app.ts"), "OLD");
    writeFileSync(join(pkgDir, "src", "app.ts"), "NEW");
    const tarPath = join(root, "rel.tar.gz");
    // Run from `root` with relative paths so no Windows drive-letter (`C:\…`)
    // reaches tar — GNU tar reads the colon in `czf C:\…` as a remote rsh host
    // ("Cannot connect to C:"). Relative names work for GNU tar and bsdtar alike.
    execFileSync("tar", ["czf", "rel.tar.gz", "pkg"], { cwd: root });

    const m = new OTAManager("o", "r", join(root, "lax"));
    // Empty commit ⇒ no integrity binding ⇒ must throw BEFORE extracting.
    await expect(m.applyUpdate(tarPath, installDir, "v0", "")).rejects.toThrow(
      /no resolved commit/i
    );
    // The install file must be untouched — nothing was extracted over it.
    expect(readFileSync(join(installDir, "src", "app.ts"), "utf-8")).toBe("OLD");

    rmSync(root, { recursive: true, force: true });
  });

  it("downloadRollingSource REFUSES to fetch without a resolved commit", async () => {
    // Empty commit ⇒ no immutable URL to pin ⇒ must reject before any fetch.
    await expect(ota.downloadRollingSource("")).rejects.toThrow(/no resolved commit/i);
  });
});

describe("OTAManager — only CI-published, verified bytes are installable", () => {
  // The updater used to fall back to GitHub's on-demand archive/<sha>.tar.gz
  // when no checksum was published. Those bytes are unproven AND unhashable,
  // so the fallback quietly reinstated exactly what the CI gate exists to
  // prevent. These pin that no such path survives.
  const SHA = "7ba4c12da91ca7633dc5fda236450a4b4b7af13b";
  let calls: string[];
  let realFetch: typeof globalThis.fetch;

  beforeEach(() => {
    calls = [];
    realFetch = globalThis.fetch;
  });
  afterEach(() => { globalThis.fetch = realFetch; });

  const stub = (handler: (url: string) => { ok: boolean; status: number; body?: Buffer | string }) => {
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      const r = handler(url);
      return {
        ok: r.ok,
        status: r.status,
        text: async () => String(r.body ?? ""),
        arrayBuffer: async () => {
          const b = Buffer.isBuffer(r.body) ? r.body : Buffer.from(String(r.body ?? ""));
          return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
        },
      };
    }) as unknown as typeof globalThis.fetch;
  };

  it("refuses the commit when no checksum is published — no archive fallback", async () => {
    stub(() => ({ ok: false, status: 404 }));
    await expect(ota.downloadRollingSource(SHA)).rejects.toThrow(/no published checksum/i);
    // The unverified archive URL must never be requested.
    expect(calls.some((u) => u.includes("/archive/"))).toBe(false);
  });

  it("refuses when the checksum exists but the asset does not", async () => {
    stub((url) => url.endsWith(".sha256")
      ? { ok: true, status: 200, body: `${"0".repeat(64)}  x.tar.gz` }
      : { ok: false, status: 404 });
    await expect(ota.downloadRollingSource(SHA)).rejects.toThrow(/verified source asset fetch failed/i);
    expect(calls.some((u) => u.includes("/archive/"))).toBe(false);
  });

  it("refuses bytes that do not match the published checksum", async () => {
    stub((url) => url.endsWith(".sha256")
      ? { ok: true, status: 200, body: `${"a".repeat(64)}  x.tar.gz` }
      : { ok: true, status: 200, body: Buffer.from("tampered payload") });
    await expect(ota.downloadRollingSource(SHA)).rejects.toThrow(/checksum mismatch/i);
  });

  it("writes the payload only when the published checksum matches the bytes", async () => {
    const payload = Buffer.from("verified payload bytes");
    const digest = createHash("sha256").update(payload).digest("hex");
    stub((url) => url.endsWith(".sha256")
      ? { ok: true, status: 200, body: `${digest}  lax-source-${SHA}.tar.gz` }
      : { ok: true, status: 200, body: payload });
    const path = await ota.downloadRollingSource(SHA);
    expect(readFileSync(path)).toEqual(payload);
    expect(calls[0]).toContain(`lax-source-${SHA}.tar.gz.sha256`);
  });
});

// A download prepared in the background waits, validated, in its own folder;
// the install changes only when it is landed (update-rolling.ts).
describe("OTAManager — stage, then land", () => {
  it("stages without touching the install, lands the staged tree, and can discard one instead", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lax-ota-stage-")));
    const installDir = join(root, "install");
    const pkgDir = join(root, "pkg");
    mkdirSync(join(installDir, "src"), { recursive: true });
    mkdirSync(join(pkgDir, "src"), { recursive: true });
    writeFileSync(join(installDir, "src", "app.ts"), "OLD");
    writeFileSync(join(pkgDir, "src", "app.ts"), "NEW");
    execFileSync("tar", ["czf", "rel.tar.gz", "pkg"], { cwd: root });
    const target = "deadbeefcafebabe0000000000000000feedface";
    const m = new OTAManager("o", "r", join(root, "lax"));

    const staged = await m.stageExtract(join(root, "rel.tar.gz"), target, async () => ({ ok: true, detail: "", depsChanged: false }));
    expect(readFileSync(join(installDir, "src", "app.ts"), "utf-8")).toBe("OLD");
    expect(existsSync(staged.extractDir)).toBe(true);
    expect(staged.version).toBe("rel");

    await m.landExtract(staged.extractDir, installDir, "rolling", target, staged.version);
    expect(readFileSync(join(installDir, "src", "app.ts"), "utf-8")).toBe("NEW");
    expect(existsSync(staged.extractDir)).toBe(false);
    expect(await m.getHistory()).toMatchObject([{ status: "applied", targetVersion: target, version: "rel" }]);

    const again = await m.stageExtract(join(root, "rel.tar.gz"), target);
    await m.discardExtract(again.extractDir);
    expect(existsSync(again.extractDir)).toBe(false);
    rmSync(root, { recursive: true, force: true });
  });
});
