/**
 * An upload that fails leaves its commit in the sync repository with a clean
 * working tree. The next sync has nothing new to commit, and must still upload
 * that commit instead of reporting "Nothing to sync" and leaving it there.
 *
 * Runs the real push with real git against a local bare repository. Only init()
 * is stubbed: it refuses to run without a token, and none is supplied here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { getRuntimeConfig, setRuntimeConfig, workspaceRoot } from "../config.js";
import { settingsPath } from "../settings.js";
import type { LAXConfig } from "../types.js";
import { AgentSync } from "./index.js";

const NOTHING = "Nothing to sync";

let root = "";
let dataDir = "";
let syncRepo = "";
let origin = "";
let sync: AgentSync;
let savedConfig: LAXConfig | null = null;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf-8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
const head = (): string => git(syncRepo, "rev-parse", "HEAD");
const uploaded = (): string => git(origin, "rev-parse", "refs/heads/main");

function expectInTemp(path: string, what: string): void {
  const real = existsSync(path) ? realpathSync.native(path) : resolve(path);
  const inside = relative(realpathSync.native(tmpdir()), real);
  expect(inside !== "" && !inside.startsWith("..") && !isAbsolute(inside), `${what} must be under the temp folder: ${real}`).toBe(true);
}

/** Every place a push reads, writes or sends to is this test's own. */
function expectClosed(): void {
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) expect(process.env[name], name).toBeUndefined();
  expect(process.env.GIT_ALLOW_PROTOCOL).toBe("file");
  expectInTemp(dataDir, "the data folder");
  expectInTemp(syncRepo, "the sync repository");
  expectInTemp(git(syncRepo, "rev-parse", "--absolute-git-dir"), "the sync repository's git folder");
  expectInTemp(git(syncRepo, "remote", "get-url", "--push", "origin"), "origin");
  expectInTemp(workspaceRoot(), "the workspace");
}

/** Point sync, and the repository's origin with it, at `path`. */
function useOrigin(path: string): void {
  expectInTemp(path, "origin");
  git(syncRepo, "remote", "set-url", "origin", path);
  sync.saveConfig({ repoUrl: path });
}

/** A note is written and its upload fails, as when the remote is out of reach. */
async function pushWhileUnreachable(): Promise<{ success: boolean; message: string }> {
  writeFileSync(join(dataDir, "memory", "note.md"), "written while the remote was out of reach\n");
  useOrigin(join(root, "unreachable.git"));
  const result = await sync.push();
  useOrigin(origin);
  return result;
}

beforeEach(async () => {
  expectInTemp(homedir(), "the home folder");
  expectInTemp(settingsPath(), "the settings file");
  root = mkdtempSync(join(tmpdir(), "lax-sync-stranded-"));
  dataDir = join(root, "data");
  syncRepo = join(dataDir, "sync-repo");
  origin = join(root, "origin.git");
  const workspace = join(root, "app", "workspace");
  for (const dir of [join(dataDir, "memory"), syncRepo, origin, workspace]) mkdirSync(dir, { recursive: true });
  const globalConfig = join(root, "gitconfig");
  writeFileSync(globalConfig, "");
  vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);

  savedConfig = getRuntimeConfig();
  setRuntimeConfig({ ...savedConfig, workspace });

  git(origin, "init", "-q", "--bare", "-b", "main");
  git(syncRepo, "init", "-q", "-b", "main");
  git(syncRepo, "remote", "add", "origin", origin);
  writeFileSync(join(dataDir, "sync-config.json"), JSON.stringify({ enabled: true, repoUrl: origin }));
  writeFileSync(join(dataDir, "memory", "note.md"), "first note\n");
  sync = new AgentSync(dataDir, () => undefined);
  vi.spyOn(sync, "init").mockResolvedValue(true);

  expectClosed();
  expect(await sync.push()).toEqual({ success: true, message: "Synced" });
  expect(uploaded()).toBe(head());
}, 60_000);

afterEach(async () => {
  if (savedConfig) setRuntimeConfig(savedConfig);
  savedConfig = null;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  root = "";
}, 30_000);

describe("a sync after an upload that failed", () => {
  it("reports the failed upload as a failure and keeps its commit on this computer", async () => {
    const before = head();
    const lastSync = sync.getStatus().lastSync;

    const failed = await pushWhileUnreachable();

    expect(failed.success).toBe(false);
    expect(failed.message).toContain("the upload failed");
    expect(sync.getStatus().lastSync).toBe(lastSync);
    expect(git(syncRepo, "rev-parse", "HEAD~1")).toBe(before);
    expect(git(syncRepo, "show", "HEAD:memory/note.md")).toContain("out of reach");
    expect(uploaded()).toBe(before);
  }, 60_000);

  it("uploads the commit left behind although nothing new changed", async () => {
    await pushWhileUnreachable();
    const stranded = head();
    expect(uploaded()).not.toBe(stranded);
    expect(git(syncRepo, "status", "--porcelain")).toBe("");

    const result = await sync.push();

    expect(uploaded()).toBe(stranded);
    expect(head()).toBe(stranded);
    expect(result.success).toBe(true);
    expect(result.message).not.toBe(NOTHING);
  }, 60_000);

  it("has nothing to sync when the tree is clean and every commit is uploaded", async () => {
    const before = uploaded();
    expect(git(syncRepo, "status", "--porcelain")).toBe("");

    expect(await sync.push()).toEqual({ success: true, message: NOTHING });

    expect(uploaded()).toBe(before);
    expect(head()).toBe(before);
  }, 60_000);
});