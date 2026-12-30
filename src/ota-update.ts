import { mkdir, writeFile, rm, utimes, readdir, readFile } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { removeTreeAroundLinks } from "./agency/worktree-junctions.js";
import { extractTarball } from "./ota-extract.js";
import { getLaxDir } from "./lax-data-dir.js";
import { fetchRollingPointer } from "./ota-rolling-pointer.js";
import { createLogger } from "./logger.js";
import { UpdateRollbackTransaction, type UpdateRollbackJournal } from "./update-rollback.js";
import { changedUpdatePaths, copyUpdatePaths } from "./update-changed-paths.js";
import { leftoverPaths, removeLeftoverPaths } from "./update-leftovers.js";
import { clearBootStatus, createBootStatusWriter } from "./update-boot-status.js";
import { finishAppliedUpdate } from "./update-finish-applied.js";
import { fetchUpdateBytes } from "./update-download.js";
import { recordUpdateSuccess } from "./update-recovery.js";
import { clearInterruptedUpdate, recordInterruptedUpdate } from "./update-interrupted.js";
import { updateStepCount } from "./update-progress.js";

/** What boot recovery did: nothing pending, finished an update whose files
 *  were all in place, or undid one (the process then runs the update's code
 *  over the restored files, so a desktop server relaunches). */
export type UpdateRecovery = "none" | "finished" | "rolled-back";
import {
  markHistoryRolledBack, readInstalledCommit, readUpdateHistory, upsertAppliedHistory,
  writeInstalledCommit, writeUpdateHistory, type UpdateHistoryEntry,
} from "./ota-update-state.js";

const logger = createLogger("ota-update");
const ARCHIVE_NAME = /^main-([0-9a-f]{40})-verified\.tar\.gz$/;

// Cleanup must never decide an update's outcome: a probe process's handles
// can linger for a couple of seconds after kill on Windows, making an
// immediate rm throw EBUSY — which previously masked the real result. An
// extract is linked to the live install's node_modules while it is validated,
// so it is never deleted with one of those links still in it.
async function rmBestEffort(path: string): Promise<boolean> {
  return removeTreeAroundLinks(path, (reason) =>
    logger.warn(`[ota] could not remove ${path}: ${reason} — leaving it for the next sweep`));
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
    const sumRes = await fetchUpdateBytes(fetch, `${assetBase}.sha256`, `the checksum of ${commit.slice(0, 7)}`);
    if (!sumRes.ok) {
      throw new Error(
        `Update rejected: no published checksum for ${commit.slice(0, 7)} (HTTP ${sumRes.status}). ` +
        "Only CI-published, verified builds are installable."
      );
    }
    const published = sumRes.bytes.toString("utf-8");
    const verifiedPath = join(this.updatesDir, `main-${commit}-verified.tar.gz`);
    // An interrupted attempt's download, kept by the boot sweep: reused only
    // when its bytes still match the published checksum.
    if (existsSync(verifiedPath)) {
      try {
        assertSha256(await readFile(verifiedPath), published);
        logger.info(`[ota] reusing the verified download of ${commit.slice(0, 7)}`);
        return verifiedPath;
      } catch { await rmBestEffort(verifiedPath); }
    }
    const assetRes = await fetchUpdateBytes(fetch, assetBase, `update ${commit.slice(0, 7)}`);
    if (!assetRes.ok) {
      throw new Error(`Update rejected: verified source asset fetch failed (HTTP ${assetRes.status}).`);
    }
    const buf = assetRes.bytes;
    assertSha256(buf, published);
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
      let verdict: Awaited<ReturnType<typeof validate>>;
      try { verdict = await validate(extractDir); }
      catch (e) {
        await rmBestEffort(extractDir);
        throw e;
      }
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

    // Back up and overwrite ONLY the files whose bytes this update changes
    // (update-changed-paths.ts), and remove the ones it no longer has
    // (update-leftovers.ts) — never the whole install dir. For desktop
    // builds the install dir IS the Electron userData dir, so a whole-dir copy
    // hits Singleton sockets/lock files (copyfile ENOENT on SingletonCookie)
    // and gigabytes of cache.
    const paths = await changedUpdatePaths(extractDir, installDir);
    const leftovers = await leftoverPaths(extractDir, installDir);
    logger.info(`[ota] update changes ${paths.length} file(s) and removes ${leftovers.length}`);
    await this.rollback.begin(installDir, currentVersion, expectedCommit, [...paths, ...leftovers],
      (done, total) => updateStepCount("Backing up the current version", done, total, 0, 0.5));
    try {
      await copyUpdatePaths(extractDir, installDir, paths,
        (done, total) => updateStepCount("Installing the new files", done, total, 0.5, 1));
      await removeLeftoverPaths(installDir, leftovers);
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
  async recoverAtBoot(installDir: string): Promise<UpdateRecovery> {
    void this.sweepUpdateLeftovers()
      .then((n) => { if (n > 0) logger.info(`[ota] removed ${n} leftover update download(s)`); })
      .catch((e) => logger.warn(`[ota] leftover sweep failed: ${(e as Error).message}`));
    clearBootStatus(this.laxDir);
    return this.recoverPendingUpdate(installDir, true);
  }

  /**
   * Removes what earlier runs left in the updates folder: extract folders
   * that a failed removal or an interrupted update left behind, and every
   * downloaded source archive but the newest one of a version not yet
   * installed. That one is what an interrupted update downloaded, and the
   * retry reuses it (downloadRollingSource re-checks its checksum) instead of
   * fetching it again. Run at boot, when none is in use: a prepared update
   * lives only in memory (update-staging.ts) and is prepared again after a
   * restart. Returns how many it removed.
   */
  async sweepUpdateLeftovers(): Promise<number> {
    let names: string[];
    try { names = await readdir(this.updatesDir); }
    catch { return 0; } // no updates folder yet: nothing was ever downloaded
    const installed = await this.readInstalledCommit();
    const archives = names.filter((n) => ARCHIVE_NAME.test(n));
    const pending = archives.filter((n) => n.match(ARCHIVE_NAME)![1] !== installed);
    const mtime = (n: string): number => { try { return statSync(join(this.updatesDir, n)).mtimeMs; } catch { return 0; } };
    const keep = pending.sort((a, b) => mtime(b) - mtime(a))[0];
    const leftovers = names.filter((n) => /^extract-\d+$/.test(n) || (ARCHIVE_NAME.test(n) && n !== keep));
    let removed = 0;
    for (const name of leftovers) if (await rmBestEffort(join(this.updatesDir, name))) removed++;
    return removed;
  }

  async confirmUpdate(commit: string): Promise<void> {
    await this.rollback.markVerified(commit);
    clearInterruptedUpdate(this.laxDir);
  }

  /**
   * Settles an update a crash or a quit left part-way. A transaction that
   * stopped while files were still being backed up or copied ("backing-up",
   * "active") is undone. One that stopped after every file was copied
   * ("applied": a tree that was built and test-booted before it landed, with
   * only dependencies and two records left to write) is finished instead
   * (update-finish-applied.ts): undoing it threw away a good update and, at
   * boot, rewrote 27k files under a spinner for minutes. A finish that fails
   * falls back to the undo. At boot (`reportProgress`), progress goes to the
   * boot-status file the desktop's splash reads.
   */
  async recoverPendingUpdate(installDir: string, reportProgress = false): Promise<UpdateRecovery> {
    // The install is known good on two paths: a later completed install
    // displaced the journal, or the update it records was verified. Only then
    // are the superseded archives spare, and only then are the old ones pruned.
    const superseded = await this.rollback.archiveSupersededByCompletedInstall(installDir);
    let pending = await this.rollback.read(installDir);
    if (!pending) {
      if (superseded) await this.rollback.pruneSupersededArchives();
      return "none";
    }
    if (pending.status === "verified") {
      await this.rollback.clearVerified();
      await this.rollback.pruneSupersededArchives();
      recordUpdateSuccess(this.laxDir);
      return "none";
    }
    if (pending.status === "applied" && await this.finishApplied(installDir, pending, reportProgress)) return "finished";
    const status = reportProgress ? createBootStatusWriter(this.laxDir, "update-rollback") : null;
    try {
      if (pending.status !== "restored") {
        pending = await this.rollback.restore(installDir, pending.targetVersion, "interrupted update transaction", status?.report);
      }
      status?.report("finishing", 0, 0);
      if (/^[0-9a-f]{40}$/.test(pending.previousVersion)) await this.writeInstalledCommit(pending.previousVersion);
      else await rm(this.installedCommitPath, { force: true });
      await markHistoryRolledBack(this.historyPath, pending.id, pending.previousVersion, pending.targetVersion);
      await this.rollback.clearRestored();
      recordInterruptedUpdate(this.laxDir, {
        targetVersion: pending.targetVersion, previousVersion: pending.previousVersion, undoneAt: new Date().toISOString(),
      });
    } finally {
      status?.clear();
    }
    return "rolled-back";
  }

  private async finishApplied(installDir: string, journal: UpdateRollbackJournal, reportProgress: boolean): Promise<boolean> {
    const status = reportProgress ? createBootStatusWriter(this.laxDir, "update-finish") : null;
    try {
      return await finishAppliedUpdate(installDir, journal, {
        historyPath: this.historyPath,
        writeInstalledCommit: (commit) => this.writeInstalledCommit(commit),
        markVerified: async (commit) => {
          await this.rollback.markVerified(commit);
          clearInterruptedUpdate(this.laxDir);
          await this.rollback.clearVerified();
          await this.rollback.pruneSupersededArchives();
          // The update is installed: an error an earlier attempt left in
          // update-health (a dropped download's "terminated") is over.
          recordUpdateSuccess(this.laxDir);
        },
        onStart: () => status?.report("finishing", 0, 0),
      });
    } finally {
      status?.clear();
    }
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
}
