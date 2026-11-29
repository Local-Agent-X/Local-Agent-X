import { mkdir, writeFile, rm, copyFile, utimes, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { extractTarball } from "./ota-extract.js";
import { getLaxDir } from "./lax-data-dir.js";
import { fetchRollingPointer } from "./ota-rolling-pointer.js";
import { createLogger } from "./logger.js";
import { UpdateRollbackTransaction } from "./update-rollback.js";
import {
  markHistoryRolledBack, readInstalledCommit, readUpdateHistory, upsertAppliedHistory,
  writeInstalledCommit, writeUpdateHistory, type UpdateHistoryEntry,
} from "./ota-update-state.js";

const logger = createLogger("ota-update");

// Cleanup must never decide an update's outcome: a probe process's handles
// can linger for a couple of seconds after kill on Windows, making an
// immediate rm throw EBUSY — which previously masked the real result.
async function rmBestEffort(path: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { await rm(path, { recursive: true, force: true }); return; }
    catch (e) {
      if (attempt >= 5) {
        logger.warn(`[ota] could not remove ${path}: ${(e as Error).message} — leaving it for the next sweep`);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 600));
    }
  }
}

/**
 * Throw unless `buf` hashes to `expectedHex` (SHA-256). Tolerates the
 * `<hash>  <filename>` shape a `sha256sum` file uses by taking the first token.
 * Pure + exported so the verify gate is unit-testable without a network fetch.
 */
export function assertSha256(buf: Buffer, expectedHex: string): void {
  const want = expectedHex.trim().toLowerCase().split(/\s+/)[0] || "";
  if (!/^[0-9a-f]{64}$/.test(want)) {
    throw new Error("Update rejected: published checksum is malformed.");
  }
  const got = createHash("sha256").update(buf).digest("hex");
  if (got !== want) {
    throw new Error(`Update rejected: source checksum mismatch (expected ${want.slice(0, 12)}…, got ${got.slice(0, 12)}…).`);
  }
}

export class OTAManager {
  private laxDir: string;
  private historyPath: string;
  private backupDir: string;
  private updatesDir: string;
  private installedCommitPath: string;
  private repoOwner: string;
  private repoName: string;
  private rollback: UpdateRollbackTransaction;

  constructor(
    repoOwner = "Local-Agent-X",
    repoName = "Local-Agent-X",
    laxDir?: string,
    fault: (point: string) => void = () => {},
  ) {
    this.repoOwner = repoOwner;
    this.repoName = repoName;
    this.laxDir = laxDir ?? getLaxDir();
    this.historyPath = join(this.laxDir, "update-history.json");
    this.backupDir = join(this.laxDir, "backups");
    this.updatesDir = join(this.laxDir, "updates");
    this.installedCommitPath = join(this.laxDir, "installed-source.json");
    this.rollback = new UpdateRollbackTransaction(this.laxDir, fault);
  }

  // ── Rolling channel (tarball installs that track `main`) ──
  //
  // A git checkout knows its commit via `git rev-parse`; a tarball install
  // doesn't, so we record the commit we last applied here and compare it to
  // the newest CI-proven commit to decide "is there an update".

  async readInstalledCommit(): Promise<string | null> {
    return readInstalledCommit(this.installedCommitPath);
  }

  async writeInstalledCommit(commit: string): Promise<void> {
    await this.init();
    await writeInstalledCommit(this.installedCommitPath, commit);
  }

  // Resolve the newest commit CI has PROVEN builds, not whatever is on main.
  //
  // Publishing order in rolling-source.yml is the invariant this relies on: a
  // commit is built, its verified asset uploaded, and only then does the
  // pointer advance. So a pointer always names a commit that has an asset and
  // that passed the same `npm run build` the local gate runs.
  async resolveRollingTarget(): Promise<{ commit: string; subject: string }> {
    const pointer = await fetchRollingPointer(this.repoOwner, this.repoName);
    return { commit: pointer.commit, subject: pointer.subject };
  }

  // Fetch the published, checksum-verified source asset for a resolved commit.
  //
  // There is deliberately NO fallback to GitHub's on-demand
  // `archive/<sha>.tar.gz`. Those bytes are not byte-stable, so they cannot be
  // pre-hashed, and reaching for them on a missing asset would route the
  // install straight back to unproven code — the exact failure the pointer
  // exists to prevent. A missing asset means CI has not published this commit;
  // that is a refusal, not a reason to improvise.
  async downloadRollingSource(commit: string): Promise<string> {
    if (!commit) {
      throw new Error(
        "Update rejected: no resolved commit. The rolling update must pin an immutable commit before downloading."
      );
    }
    await this.init();

    const assetBase = `https://github.com/${this.repoOwner}/${this.repoName}/releases/download/rolling/lax-source-${commit}.tar.gz`;
    const sumRes = await fetch(`${assetBase}.sha256`, { redirect: "follow" });
    if (!sumRes.ok) {
      throw new Error(
        `Update rejected: no published checksum for ${commit.slice(0, 7)} (HTTP ${sumRes.status}). ` +
        "Only CI-published, verified builds are installable."
      );
    }
    const assetRes = await fetch(assetBase, { redirect: "follow" });
    if (!assetRes.ok) {
      throw new Error(`Update rejected: verified source asset fetch failed (HTTP ${assetRes.status}).`);
    }
    const buf = Buffer.from(await assetRes.arrayBuffer());
    assertSha256(buf, await sumRes.text());
    const verifiedPath = join(this.updatesDir, `main-${commit}-verified.tar.gz`);
    await writeFile(verifiedPath, buf);
    return verifiedPath;
  }

  async init(): Promise<void> {
    for (const dir of [this.laxDir, this.backupDir, this.updatesDir]) {
      if (!existsSync(dir)) {
        await mkdir(dir, { recursive: true });
      }
    }
    if (!existsSync(this.historyPath)) {
      await writeUpdateHistory(this.historyPath, []);
    }
  }

  /** Extract + validate, then copy over the install: the two halves below, back to back. */
  async applyUpdate(
    tarPath: string,
    installDir: string,
    currentVersion: string,
    expectedCommit: string,
    /** Gate the extracted tree before it overwrites the install (see
     *  update-pipeline.ts validateExtractedUpdate). A failed validation
     *  removes the extract and throws — the install is never touched. */
    validate?: (extractDir: string) => Promise<{ ok: boolean; detail: string; depsChanged: boolean }>
  ): Promise<{ depsChanged: boolean }> {
    const staged = await this.stageExtract(tarPath, expectedCommit, validate);
    await this.landExtract(staged.extractDir, installDir, currentVersion, expectedCommit, staged.version);
    return { depsChanged: staged.depsChanged };
  }

  /**
   * First half: extract the verified tarball into its own folder and validate
   * it there, without touching the install. The folder is kept for
   * {@link landExtract}; a prepared update waits in it (update-staging.ts).
   */
  async stageExtract(
    tarPath: string,
    expectedCommit: string,
    validate?: (extractDir: string) => Promise<{ ok: boolean; detail: string; depsChanged: boolean }>
  ): Promise<{ extractDir: string; depsChanged: boolean; version: string }> {
    // Integrity gate: never extract bytes over the live install dir unless they
    // are bound to a resolved commit. The rolling path resolves the CI pointer
    // → sha, downloads that sha's checksum-verified asset, and passes the sha
    // here; an empty/missing commit means the bytes have no integrity binding,
    // so we REFUSE rather than `tar xzf` + copy them. This is the single
    // chokepoint guarding the extract — see ota-update.test.ts.
    if (!expectedCommit) {
      throw new Error(
        "Update rejected: no resolved commit bound to the downloaded bytes. Refusing to extract unverified source over the install."
      );
    }

    // Extract first so we can back up exactly what this update will overwrite.
    await this.init();
    const extractDir = join(this.updatesDir, `extract-${Date.now()}`);
    await mkdir(extractDir, { recursive: true });

    try {
      await extractTarball(tarPath, extractDir);
    } catch (e) {
      await rmBestEffort(extractDir);
      throw e;
    }

    // Validation gate: run the same build/bind/smoke gates a self_edit gets,
    // against the extracted tree, BEFORE anything overwrites the install. A
    // failing candidate never lands — this replaces the old blind copy.
    let depsChanged = false;
    if (validate) {
      const verdict = await validate(extractDir);
      depsChanged = verdict.depsChanged;
      if (!verdict.ok) {
        await rmBestEffort(extractDir);
        throw new Error(`Update rejected — extracted source failed validation: ${verdict.detail}`);
      }
    }
    const version = tarPath.match(/([^/\\]+)\.tar\.gz$/)?.[1] ?? "unknown";
    return { extractDir, depsChanged, version };
  }

  /**
   * Second half: copy a validated extract over the install, under the durable
   * rollback transaction, and record it. A pending transaction from an
   * interrupted earlier update is recovered first.
   */
  async landExtract(extractDir: string, installDir: string, currentVersion: string, expectedCommit: string, version: string): Promise<void> {
    await this.recoverPendingUpdate(installDir);

    // Back up ONLY the install files this update overwrites — never the whole
    // install dir. For desktop builds the install dir IS the Electron userData
    // dir, so a whole-dir copy hits Singleton sockets/lock files (copyfile
    // ENOENT on SingletonCookie) and gigabytes of cache. The overlapping
    // source is all we need to roll back.
    const paths = await this.updatePaths(extractDir);
    await this.rollback.begin(installDir, currentVersion, expectedCommit, paths);
    try {
      await this.copyDirectory(extractDir, installDir);
      await this.rollback.markApplied(expectedCommit);
    } catch (error) {
      await this.rollback.restore(installDir, expectedCommit, `update mutation failed: ${(error as Error).message}`);
      throw new Error(`Update rolled back after mutation failed: ${(error as Error).message}`);
    }

    // Preserve both build-freshness signals. The extract carries validated,
    // freshly-built server AND desktop dist trees, but copyFile stamps
    // copy-time mtimes and `dist` sorts before `src`. Post-copy source files
    // therefore look newer unless both runtime entrypoints are refreshed.
    // Missing the desktop entrypoint caused every successful native update to
    // reopen with a false "Desktop app build is out of date" warning.
    // Best-effort: a touch failure only costs one redundant rebuild/warning;
    // it never changes which code was validated or copied.
    const builtEntrypoints = [
      join(installDir, "dist", "index.js"),
      join(installDir, "desktop", "dist", "main.js"),
    ];
    const now = new Date();
    for (const entrypoint of builtEntrypoints) {
      if (!existsSync(entrypoint)) continue;
      try {
        await utimes(entrypoint, now, now);
      } catch (e) {
        logger.warn(`[ota] could not refresh ${entrypoint} mtime: ${(e as Error).message}`);
      }
    }

    // record in history
    try {
      const applied = await this.rollback.read(installDir);
      if (!applied || applied.status !== "applied") throw new Error("Applied update transaction is missing.");
      await upsertAppliedHistory(this.historyPath, {
        version,
        appliedAt: new Date().toISOString(),
        status: "applied",
        previousVersion: currentVersion,
        targetVersion: expectedCommit,
        transactionId: applied.id,
      });
    } catch (error) {
      const restored = await this.rollback.restore(installDir, expectedCommit, `update report failed: ${(error as Error).message}`);
      await markHistoryRolledBack(this.historyPath, restored.id, restored.previousVersion, restored.targetVersion);
      throw new Error(`Update rolled back after report persistence failed: ${(error as Error).message}`);
    }

    // clean up extract dir
    await rmBestEffort(extractDir);
  }

  /** Removes a prepared extract that will not be landed. */
  async discardExtract(extractDir: string): Promise<void> {
    await rmBestEffort(extractDir);
  }

  /** Boot: clear what earlier runs left in the updates folder, in the
   *  background (the folder is listed at once, before the server takes a
   *  request that could start a download; removing an extract can take
   *  seconds), and recover an update a crash interrupted. */
  async recoverAtBoot(installDir: string): Promise<void> {
    void this.sweepUpdateLeftovers()
      .then((n) => { if (n > 0) logger.info(`[ota] removed ${n} leftover update download(s)`); })
      .catch((e) => logger.warn(`[ota] leftover sweep failed: ${(e as Error).message}`));
    await this.recoverPendingUpdate(installDir);
  }

  /**
   * Removes what earlier runs left in the updates folder: downloaded source
   * archives (each is read once, by the extract after it) and extract folders
   * that a failed removal or an interrupted update left behind. Run at boot,
   * when none is in use: a prepared update lives only in memory
   * (update-staging.ts) and is prepared again after a restart, and an update
   * relaunches the app once it lands. Returns how many it removed.
   */
  async sweepUpdateLeftovers(): Promise<number> {
    let names: string[];
    try { names = await readdir(this.updatesDir); }
    catch { return 0; } // no updates folder yet: nothing was ever downloaded
    const leftovers = names.filter((n) => /^extract-\d+$/.test(n) || /^main-[0-9a-f]{40}-verified\.tar\.gz$/.test(n));
    for (const name of leftovers) await rmBestEffort(join(this.updatesDir, name));
    return leftovers.length;
  }

  async confirmUpdate(commit: string): Promise<void> {
    await this.rollback.markVerified(commit);
  }

  async recoverPendingUpdate(installDir: string): Promise<void> {
    // The install is known good on two paths: a later completed install
    // displaced the journal, or the update it records was verified. Only then
    // are the superseded archives spare, and only then are the old ones pruned.
    const superseded = await this.rollback.archiveSupersededByCompletedInstall(installDir);
    let pending = await this.rollback.read(installDir);
    if (!pending) {
      if (superseded) await this.rollback.pruneSupersededArchives();
      return;
    }
    if (pending.status === "verified") {
      await this.rollback.clearVerified();
      await this.rollback.pruneSupersededArchives();
      return;
    }
    if (pending.status !== "restored") {
      pending = await this.rollback.restore(installDir, pending.targetVersion, "interrupted update transaction");
    }
    if (/^[0-9a-f]{40}$/.test(pending.previousVersion)) await this.writeInstalledCommit(pending.previousVersion);
    else await rm(this.installedCommitPath, { force: true });
    await markHistoryRolledBack(this.historyPath, pending.id, pending.previousVersion, pending.targetVersion);
    await this.rollback.clearRestored();
  }

  async rollbackUpdate(installDir: string, expectedCommit?: string): Promise<void> {
    const pending = await this.rollback.read(installDir);
    if (!pending) throw new Error("No update to roll back");
    if (expectedCommit && pending.targetVersion !== expectedCommit) {
      throw new Error("Rollback target does not match the selected update");
    }
    await this.rollback.restore(installDir, pending.targetVersion, "update verification failed");
    if (/^[0-9a-f]{40}$/.test(pending.previousVersion)) await this.writeInstalledCommit(pending.previousVersion);
    else await rm(this.installedCommitPath, { force: true });
    await markHistoryRolledBack(this.historyPath, pending.id, pending.previousVersion, pending.targetVersion);
  }

  async getHistory(): Promise<UpdateHistoryEntry[]> {
    return this.readHistory();
  }

  private async readHistory(): Promise<UpdateHistoryEntry[]> {
    return readUpdateHistory(this.historyPath);
  }

  private async copyDirectory(src: string, dest: string, topLevel = true): Promise<void> {
    const { readdir } = await import("node:fs/promises");
    await mkdir(dest, { recursive: true });
    const entries = await readdir(src, { withFileTypes: true });
    for (const entry of entries) {
      // node_modules is never copied over the install — deps are managed by a
      // junction (deps unchanged) or a post-copy `npm ci` (deps changed), per
      // validateExtractedUpdate. Walking it here both duplicates the tree and,
      // worse, overwrites native .node modules the running process holds loaded
      // → EBUSY on Windows. Junctions/symlinks are skipped for the same reason:
      // a walked junction reaches the live install's real node_modules. The
      // extract's node_modules is normally removed pre-copy, but survives when
      // junction cleanup is stuck — this enforces the invariant regardless.
      if (entry.name === "node_modules" || entry.isSymbolicLink() || topLevel && entry.name === "workspace") continue;
      const srcPath = join(src, entry.name);
      const destPath = join(dest, entry.name);
      if (entry.isDirectory()) {
        await this.copyDirectory(srcPath, destPath, false);
      } else {
        await copyFile(srcPath, destPath);
      }
    }
  }

  // Enumerate the exact overwrite set for the durable rollback transaction.
  // User workspace, dependency trees, and links are never update artifacts.
  private async updatePaths(extractDir: string): Promise<string[]> {
    const { readdir } = await import("node:fs/promises");
    const paths: string[] = [];
    const walk = async (rel: string): Promise<void> => {
      const entries = await readdir(join(extractDir, rel), { withFileTypes: true });
      for (const entry of entries) {
        // Mirror copyDirectory: node_modules / symlinks are never part of the
        // overwrite set, so there's nothing to back up for them.
        if (entry.name === "node_modules" || entry.isSymbolicLink() || !rel && entry.name === "workspace") continue;
        const childRel = rel ? join(rel, entry.name) : entry.name;
        if (entry.isDirectory()) { await walk(childRel); continue; }
        paths.push(childRel);
      }
    };
    await walk("");
    return paths;
  }
}
