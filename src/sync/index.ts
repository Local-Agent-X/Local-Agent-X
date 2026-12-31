import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { composeGitArgs, execGit } from "../git-safety.js";
import { createLogger } from "../logger.js";
import { gitCredentialArgs, gitCredentialEnv, SYNC_GIT_HARDENING } from "./git-auth.js";
import { syncRepoRefusal } from "./sync-repo-trust.js";
import { DEFAULT_CONFIG, type SyncConfig } from "./constants.js";
import { resolveConflicts } from "./conflict-resolver.js";
import { copyFromSync, pullReportNotes } from "./pull-files.js";
import { copyToSync, pushReportNotes } from "./push-files.js";
import { ABORT_THRESHOLD, findUnauthorizedAppDeletions, massDeleteAbortMessage, STAGED_CHANGES_ARGS } from "./mass-delete-guard.js";
import { AUTH_REJECTION_MESSAGE, formatGitError, isAuthRejection, pushFailureMessage } from "./git-error.js";
import { isLocalOnlyMode, LOCAL_ONLY_BLOCK_MESSAGE } from "../local-only-policy.js";

export type { SyncConfig } from "./constants.js";

const logger = createLogger("sync");
const execFileAsync = promisify(execFile);

// Every git child this class spawns runs with GIT_TIMEOUT_MS, so a lock file
// older than STALE_GIT_LOCK_MS cannot belong to a live git we started — it
// was left by a killed process. Younger locks are left alone (an op may be
// in flight). Keep STALE > TIMEOUT or live locks get stolen.
//
// 300s, not 30s: the first sync after a long outage is a catch-up commit of
// the entire backlog (2026-07-23: 8 wedged days ≈ 36k paths, hundreds of MB
// incl. memory.db), and add/commit/push over that legitimately outlast small
// timeouts on cold disk or a residential uplink. Failure detection is slower
// but a killed catch-up push re-wedges sync entirely — headroom wins.
const GIT_TIMEOUT_MS = 300_000;
const STALE_GIT_LOCK_MS = 360_000;

// Git warnings scale with the file count, not the failure count — a catch-up
// `add -A` over ~18k files emits one "LF will be replaced by CRLF" line each,
// ~2 MB of stderr. execFile's default maxBuffer is 1 MB, which KILLED the
// child mid-add and surfaced the truncated warning stream as the sync error
// (2026-07-23 live failure). Warnings must never be able to kill the op.
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

const REMOTE_COMMANDS = new Set(["fetch", "pull", "push"]);

export class AgentSync {
  private config: SyncConfig;
  private dataDir: string;
  private syncDir: string;
  private configPath: string;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private isSyncing = false;
  private lastSyncTime = 0;
  private getToken: () => string | undefined;
  /** Runs after a pull that created or extended session logs, with their ids.
   *  Set by the server, which owns the session store and the memory index. */
  onSessionsPulled: ((sessionIds: string[]) => void) | null = null;
  /** Runs after a pull that found chats erased on another machine still held
   *  here (session-tombstones.ts). Set by the server, which erases them. */
  onSessionsErased: ((sessionIds: string[]) => void) | null = null;

  constructor(dataDir: string, getToken: () => string | undefined) {
    this.dataDir = dataDir;
    this.syncDir = join(dataDir, "sync-repo");
    this.configPath = join(dataDir, "sync-config.json");
    this.getToken = getToken;
    this.config = this.loadConfig();
  }

  private loadConfig(): SyncConfig {
    if (existsSync(this.configPath)) {
      try { return { ...DEFAULT_CONFIG, ...JSON.parse(readFileSync(this.configPath, "utf-8")) }; } catch {}
    }
    return { ...DEFAULT_CONFIG };
  }

  saveConfig(config: Partial<SyncConfig>): void {
    this.config = { ...this.config, ...config };
    writeFileSync(this.configPath, JSON.stringify(this.config, null, 2), { encoding: "utf-8", mode: 0o600 });
  }

  getConfig(): SyncConfig { return { ...this.config }; }

  // Per-invocation git auth: the remote URL stays BARE (no secret in
  // .git/config) and the vault token is read by an inline credential helper
  // from the env — never argv, never disk. The empty credential.helper also
  // resets the host helper chain (GCM/keychain) so only the vault authorizes;
  // without that, host-cached creds the vault never approved would serve,
  // breaking the "encrypted vault is source of truth" promise. A missing token
  // means no helper at all → git can't auth → callers refuse to sync.
  // Only a command that reaches the remote is given the token: a filter or
  // merge driver git starts for a local add, commit or status never sees it.
  private git = async (...args: string[]): Promise<string> => {
    const token = REMOTE_COMMANDS.has(args[0]) ? this.getToken() : undefined;
    try {
      const stdout = await execGit(composeGitArgs([...SYNC_GIT_HARDENING, ...gitCredentialArgs(token, this.config.repoUrl), ...args]), {
        cwd: this.syncDir, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, env: gitCredentialEnv(token),
      });
      return stdout.trim();
    } catch (e) {
      throw new Error(formatGitError(e as { stderr?: string; message: string }, args[0]));
    }
  };

  async init(): Promise<boolean> {
    if (!this.config.enabled || !this.config.repoUrl) return false;
    const token = this.getToken();
    if (!token) {
      logger.warn("[sync] no GITHUB_SYNC_TOKEN in vault — sync disabled until token is restored");
      return false;
    }
    // BARE url — auth comes from the env-backed credential helper, not the URL.
    // The set-url below also migrates installs whose .git/config still has the
    // old token-embedded remote: it's overwritten with this bare one.
    const url = this.config.repoUrl;
    if (!existsSync(join(this.syncDir, ".git"))) await this.materializeRepo(url, token);
    try { await this.git("remote", "set-url", "origin", url); } catch {}
    await this.recoverStrandedGitState();
    return true;
  }

  // Guard on .git, NOT on the directory. Live failure (2026-07-14): a clone
  // failed, its fallback `git init` failed too, and the mkdir'd directory
  // survived. Every later init saw the directory, skipped the clone, and
  // returned true for a path that was not a repository at all — so push()
  // happily filled it with the user's brain via copyToSync while every git
  // command failed, and pull() reported "Could not reach remote" forever.
  // A directory is not a repo; only .git is.
  private async materializeRepo(url: string, token: string): Promise<void> {
    // A populated repo-less dir is quarantined rather than adopted in place.
    // sync-repo is a DERIVED mirror: copyToSync rebuilds every file in it from
    // dataDir, so nothing is lost by discarding it — while `git init` + reset
    // over the leftovers would stage every remote-only file (other machines'
    // data) as a DELETION, re-creating the 2026-05-05 mass-delete. Quarantine
    // keeps the bytes on disk for inspection and lets the clone below be the
    // one true path.
    if (existsSync(this.syncDir) && readdirSync(this.syncDir).length > 0) {
      const quarantine = `${this.syncDir}.broken`;
      rmSync(quarantine, { recursive: true, force: true });
      renameSync(this.syncDir, quarantine);
      logger.warn(`[sync] sync-repo had no .git — moved to ${quarantine} and re-cloning from origin`);
    }
    mkdirSync(this.syncDir, { recursive: true });
    // Let a failed clone throw. The old silent `git init` fallback is what
    // manufactured the wedged non-repo: an empty dir is retried on the next
    // sync, but a broken one is forever.
    await execGit(composeGitArgs([...SYNC_GIT_HARDENING, ...gitCredentialArgs(token, url), "clone", url, this.syncDir]), {
      cwd: dirname(this.syncDir), timeout: 300_000, maxBuffer: GIT_MAX_BUFFER, env: gitCredentialEnv(token),
    });
  }

  // A git child killed mid-flight (e.g. a hard app exit during a heartbeat
  // pull --rebase) strands .git/index.lock and rebase-merge/ — and nothing
  // ever cleaned them: the next pull --rebase failed on the lock, the
  // rebase --abort in push()'s catch failed on the SAME lock, the
  // --no-rebase fallback failed too, and every future sync was wedged until
  // the user hand-deleted the lock. Heal here so every push/pull (both go
  // through init) starts from an operable repo.
  private async recoverStrandedGitState(): Promise<void> {
    const gitDir = join(this.syncDir, ".git");
    if (!existsSync(gitDir)) return;
    const lock = join(gitDir, "index.lock");
    if (existsSync(lock)) {
      try {
        if (Date.now() - statSync(lock).mtimeMs > STALE_GIT_LOCK_MS) {
          rmSync(lock, { force: true });
          logger.warn("[sync] removed stale .git/index.lock left by a killed git process");
        }
      } catch { /* lock vanished between stat and rm — already healed */ }
    }
    // Stranded rebase: abort restores the pre-rebase branch. If abort itself
    // fails (rebase state dir is corrupt/partial), remove the state dirs so
    // git stops refusing every operation with "a rebase is in progress".
    const rebaseDirs = [join(gitDir, "rebase-merge"), join(gitDir, "rebase-apply")];
    if (rebaseDirs.some(d => existsSync(d))) {
      try {
        await this.git("rebase", "--abort");
        logger.warn("[sync] aborted a stranded rebase left by a killed git process");
      } catch {
        for (const d of rebaseDirs) rmSync(d, { recursive: true, force: true });
        rmSync(lock, { force: true });
        logger.warn("[sync] removed corrupt stranded rebase state (.git/rebase-*)");
      }
    }
    // A merge left half done (a killed git, or a sync from before the merge
    // fallback resolved its conflicts) refuses every later pull and commit.
    if (existsSync(join(gitDir, "MERGE_HEAD"))) {
      try {
        await this.git("merge", "--abort");
        logger.warn("[sync] undid a merge an earlier sync left half done");
      } catch (e) {
        logger.warn(`[sync] could not undo a half-done merge: ${(e as Error).message}`);
      }
    }
  }

  /**
   * Merge origin/main into this machine's commits. git exits non-zero exactly
   * when the merge conflicts, so the resolver runs from that failure: placed
   * after the pull, push()'s fallback never reached it and left the repo
   * mid-merge, and the other machine's sync failed every time (2026-11-27).
   * What the resolver cannot settle is aborted, so the repo is never left
   * mid-merge, and the error names the files.
   */
  private async mergeRemote(): Promise<void> {
    try {
      await this.git("pull", "--no-rebase", "origin", "main");
      return;
    } catch (e) {
      if (!this.inMerge()) throw e;
    }
    await resolveConflicts(this.syncDir, this.git);
    if (!this.inMerge()) return;
    let left = "";
    try { left = (await this.git("diff", "--name-only", "--diff-filter=U")).split("\n").filter(Boolean).join(", "); } catch { /* named below as unknown */ }
    try { await this.git("merge", "--abort"); } catch { /* recoverStrandedGitState clears it at the next sync */ }
    throw new Error(`git pull: CONFLICT not resolved in ${left || "the merge"}; the merge was undone and nothing was lost`);
  }

  private inMerge(): boolean {
    return existsSync(join(this.syncDir, ".git", "MERGE_HEAD"));
  }

  // Checked after init(), whose set-url leaves origin naming the configured
  // repository: see sync-repo-trust.ts.
  private async refusal(): Promise<string | null> {
    const refused = await syncRepoRefusal(this.syncDir, this.config.repoUrl);
    if (refused) logger.error(`[sync] ${refused}`);
    return refused;
  }

  async push(): Promise<{ success: boolean; message: string }> {
    if (isLocalOnlyMode()) return { success: false, message: LOCAL_ONLY_BLOCK_MESSAGE };
    if (!this.config.enabled || this.isSyncing) return { success: false, message: "Sync disabled or already running" };
    this.isSyncing = true;
    try {
      if (!await this.init()) { this.isSyncing = false; return { success: false, message: "Sync token missing from vault — add GITHUB_SYNC_TOKEN in Secrets, or re-paste your token in Settings → Sync." }; }
      const refused = await this.refusal();
      if (refused) return { success: false, message: refused };
      const notes = pushReportNotes(await copyToSync(this.dataDir, this.syncDir, this.config));
      await this.git("add", "-A");
      let porcelain = "";
      try { porcelain = await this.git("status", "--porcelain"); } catch {}
      // Commits from a prior cycle whose push failed (offline / rejected) stay
      // local — HEAD ahead of origin with a clean working tree. A clean tree
      // alone is NOT "nothing to sync": those commits must still be flushed, or
      // they strand forever (every later cycle sees a clean tree and bails,
      // while the heartbeat's pull keeps the "last synced" clock looking fresh).
      let ahead = false;
      try { ahead = (await this.git("rev-list", "--count", "origin/main..HEAD")) !== "0"; } catch {}
      if (!porcelain && !ahead) { this.lastSyncTime = Date.now(); this.isSyncing = false; return { success: true, message: `Nothing to sync${notes}` }; }

      // Mass-deletion circuit breaker — see sync/mass-delete-guard.ts.
      const unauthorizedDeletes = findUnauthorizedAppDeletions(await this.git(...STAGED_CHANGES_ARGS), this.syncDir);
      if (unauthorizedDeletes.length >= ABORT_THRESHOLD) {
        // Don't auto-reset — leave the staged state so the user can inspect
        // what was about to happen (`git status` / `git diff --cached` in
        // ~/.lax/sync-repo). Manual recovery: either `git reset HEAD` and
        // `git checkout -- .` to discard, or wipe and re-clone, then sync
        // again.
        const msg = massDeleteAbortMessage(unauthorizedDeletes);
        logger.error(msg);
        this.isSyncing = false;
        return { success: false, message: msg };
      }

      // Only commit when the working tree actually changed; a clean tree that
      // reached here is the ahead-of-origin flush path (commits already exist).
      if (porcelain) {
        const hostname = (await execFileAsync("hostname", [], { windowsHide: true })).stdout.trim();
        await this.git("commit", "-m", `sync from ${hostname} at ${new Date().toISOString()}`);
      }

      // When another machine has pushed since our last sync, our local
      // commit is on a divergent branch and the final push will reject
      // with non-fast-forward. Try rebase first, then merge fallback.
      // Surface why each fallback failed instead of swallowing — the
      // old code caught both rebase and merge silently, then ran push
      // anyway and bubbled up only the cryptic "Updates were rejected"
      // git push error. The user's real problem (rebase couldn't apply
      // because of conflicting writes, network blip on pull, etc.) was
      // hidden until they read the server log.
      let rebaseErr: Error | null = null;
      let mergeErr: Error | null = null;
      try {
        await this.git("pull", "--rebase", "origin", "main");
      } catch (e) {
        rebaseErr = e as Error;
        try { await this.git("rebase", "--abort"); } catch { /* nothing to abort */ }
        try {
          await this.mergeRemote();
        } catch (e2) {
          mergeErr = e2 as Error;
        }
      }
      try {
        await this.git("push", "-u", "origin", "HEAD:main");
      } catch (pushErr) {
        // Push failed — non-fast-forward when the rebase and merge fallback
        // above also failed, but a rejected credential produces the same
        // three failures and needs the opposite advice. pushFailureMessage
        // owns that choice; it names the real cause, not the downstream
        // symptom.
        const finalMsg = pushFailureMessage(
          (pushErr as Error).message, rebaseErr?.message, mergeErr?.message,
        );
        logger.error(finalMsg);
        this.isSyncing = false;
        return { success: false, message: finalMsg };
      }
      this.lastSyncTime = Date.now();
      return { success: true, message: `Synced${notes}` };
    } catch (e) {
      return { success: false, message: (e as Error).message };
    } finally { this.isSyncing = false; }
  }

  async pull(): Promise<{ success: boolean; message: string }> {
    if (isLocalOnlyMode()) return { success: false, message: LOCAL_ONLY_BLOCK_MESSAGE };
    if (!this.config.enabled || this.isSyncing) return { success: false, message: "Sync disabled or already running" };
    this.isSyncing = true;
    try {
      if (!await this.init()) { this.isSyncing = false; return { success: false, message: "Sync token missing from vault — add GITHUB_SYNC_TOKEN in Secrets, or re-paste your token in Settings → Sync." }; }
      const refused = await this.refusal();
      if (refused) return { success: false, message: refused };
      // Name the cause. The bare `catch {}` here collapsed offline, expired
      // token, wrong repo URL, missing main branch and "not a repo at all"
      // into one opaque string, with git's stderr — already attached by the
      // git() helper — thrown away at the one place it was needed.
      try { await this.git("fetch", "origin", "main"); } catch (e) {
        // A refused credential is not an unreachable remote: the network was
        // fine and the answer was "no". Saying "could not reach" sends the
        // user to look at connectivity for a problem only a new token fixes.
        const msg = isAuthRejection((e as Error).message)
          ? AUTH_REJECTION_MESSAGE
          : `Could not reach remote: ${(e as Error).message.split("\n")[0].slice(0, 300)}`;
        logger.error(`[sync] ${msg}`);
        this.isSyncing = false;
        return { success: false, message: msg };
      }
      let hasChanges = true;
      try { if (!await this.git("diff", "HEAD", "origin/main", "--stat")) hasChanges = false; } catch {}
      if (hasChanges) await this.mergeRemote();
      const report = await copyFromSync(this.dataDir, this.syncDir, this.config);
      if (report.pulledSessionIds.length > 0) this.onSessionsPulled?.(report.pulledSessionIds);
      if (report.erasedSessionIds.length > 0) this.onSessionsErased?.(report.erasedSessionIds);
      // Deliberately NOT stamping lastSyncTime here. "Last synced" must mean
      // "local state reached the remote" — only push() (success or genuinely
      // up-to-date) sets it. Stamping on every pull made the heartbeat's
      // inbound half keep the clock fresh while pushes silently failed,
      // showing "synced 14m ago" with no commit on the remote for a week.
      return { success: true, message: `${hasChanges ? "Downloaded latest" : "Synced local files"}.${pullReportNotes(report)}` };
    } catch (e) {
      return { success: false, message: (e as Error).message };
    } finally { this.isSyncing = false; }
  }

  startHeartbeat(): void {
    if (isLocalOnlyMode()) return;
    if (!this.config.enabled || this.config.interval === "manual") return;
    const ms = { after_chat: 0, "2min": 120_000, "5min": 300_000, "15min": 900_000, manual: 0 }[this.config.interval];
    if (ms > 0) {
      this.heartbeatTimer = setInterval(async () => { await this.pull(); await this.push(); }, ms);
    }
  }

  stopHeartbeat(): void {
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
  }

  /** The "after each chat" interval: a chat turn ended. Debounced like any other change. */
  onChatEnd(): void {
    if (!isLocalOnlyMode() && this.config.enabled && this.config.interval === "after_chat") this.notifyChange("chat-end");
  }

  private pushDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastChangeReasons: string[] = [];

  /**
   * Queue a debounced push triggered by a state mutation (unpin, delete
   * project, delete folder, etc.). Without this, deletes only propagate
   * on the heartbeat interval — a 15-min window where another machine
   * pulling sees stale data. The debounce coalesces a burst of mutations
   * (e.g. user unpins 5 things in a row) into a single push.
   *
   * Quiet period: 5s. Each new call resets the timer. If sync is
   * disabled or already running, this becomes a no-op.
   */
  notifyChange(reason: string): void {
    if (!this.config.enabled) return;
    this.lastChangeReasons.push(reason);
    if (this.pushDebounceTimer) clearTimeout(this.pushDebounceTimer);
    this.pushDebounceTimer = setTimeout(() => {
      this.pushDebounceTimer = null;
      // A push already running has copied its files: this change would be
      // left for some later one. Wait it out and push again.
      if (this.isSyncing) { this.notifyChange("after-running-sync"); return; }
      const reasons = this.lastChangeReasons.splice(0).join(", ");
      logger.info(`[sync] push-on-change firing: ${reasons}`);
      // push() reports a failure in its result rather than throwing.
      this.push()
        .then((r) => { if (!r.success) logger.warn(`[sync] push-on-change failed: ${r.message.slice(0, 300)}`); })
        .catch((e) => logger.warn(`[sync] push-on-change failed: ${(e as Error).message}`));
    }, 5_000);
  }

  getStatus() {
    // Include EVERY persisted flag so the settings UI can populate its
    // toggles correctly. Missing fields default to off in the UI, and
    // the next saveSyncConfig sends them back as `false`, silently
    // overwriting the on-disk `true` value. That was the bug behind
    // "workspace sync flips off after every server restart": getStatus
    // never returned syncWorkspace / syncCronJobs, so the toggles came
    // up off, the user (or auto-save) wrote them off, and the disk
    // state never recovered.
    return {
      enabled: this.config.enabled, lastSync: this.lastSyncTime, isSyncing: this.isSyncing,
      repoUrl: this.config.repoUrl, interval: this.config.interval,
      autoDownload: this.config.autoDownload, syncSessions: this.config.syncSessions,
      syncWorkspace: this.config.syncWorkspace, syncCronJobs: this.config.syncCronJobs,
      syncMissions: this.config.syncMissions, syncProtocols: this.config.syncProtocols,
    };
  }
}
