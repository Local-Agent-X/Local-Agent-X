import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, utimesSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { homedir, tmpdir } from "node:os";

import { getRuntimeConfig, setRuntimeConfig, workspaceRoot } from "../src/config.js";
import { getLaxDir } from "../src/lax-data-dir.js";
import { settingsPath } from "../src/settings.js";
import { AgentSync } from "../src/sync/index.js";
import { ABORT_THRESHOLD, findUnauthorizedAppDeletions } from "../src/sync/mass-delete-guard.js";
import { tombstoneAppEagerly } from "../src/sync/tombstones.js";
import type { LAXConfig } from "../src/types.js";
import { removeTestRoot } from "./setup/leftover-temp-roots.js";

// The mass-deletion circuit breaker in src/sync/mass-delete-guard.ts refuses to push when
// workspace apps are being deleted without matching tombstones. Its
// authorization rule is the whole point of these tests: a tombstone AUTHORIZES
// a deletion by EXISTING, not by being newly staged.
//
// The regression this locks (2026-07-28 live failure): the guard used to read
// authorization out of `git status --porcelain`, accepting only tombstones
// staged A (added) or ? (untracked). But the normal UI-delete path pairs a
// deletion with an already-tracked tombstone:
//
//   cycle 1 — user deletes app  → tombstoneAppEagerly writes the tombstone
//                               → committed, so it is now TRACKED
//   cycle 2 — writeTombstonesForDeletedApps re-stamps deletedAt (staged M)
//                               → and only NOW prunes workspace/apps/<name> (staged D)
//
// D paired with M, never A. Three such apps and every later sync aborts
// forever with "push would mass-delete N workspace apps with no matching
// tombstones" — which is exactly what happened to four apps the user had
// legitimately deleted.

// Deletions come from git (the only thing that knows a tree was pruned);
// authorization comes from the tombstones directory on disk, which after
// copyToSync holds the intended state. The cases write one "X  path" line per
// staged change; the guard reads git's NUL-ended form of the same list.
function unauthorizedDeletes(porcelain: string, dir: string): string[] {
  const staged = porcelain.split("\n").filter((line) => line !== "")
    .map((line) => `${line.slice(0, 2).trim()}\0${line.slice(3)}\0`).join("");
  return findUnauthorizedAppDeletions(staged, dir);
}

function aborts(porcelain: string, dir: string): boolean {
  return unauthorizedDeletes(porcelain, dir).length >= ABORT_THRESHOLD;
}

let syncDir: string;
let tombstonesDir: string;

beforeEach(() => {
  syncDir = mkdtempSync(join(tmpdir(), "sync-guard-test-"));
  tombstonesDir = join(syncDir, ".tombstones");
});

afterEach(() => {
  try { rmSync(syncDir, { recursive: true, force: true }); } catch {}
});

function tombstone(name: string): void {
  mkdirSync(tombstonesDir, { recursive: true });
  writeFileSync(join(tombstonesDir, `${name}.json`), JSON.stringify({
    name, deletedAt: new Date().toISOString(), deletedBy: "PMAJLABS",
  }));
}

/** One porcelain line per deleted file inside an app tree. */
function deletedApp(name: string): string {
  return `D  workspace/apps/${name}/index.html\nD  workspace/apps/${name}/app.js`;
}

// 2026-11-25: sync started pruning the build engine's own files (a stale
// .lax-build-run.json) from the mirror, a deletion inside five apps that are
// all still there. Read as deleting the apps, it aborted every later push.
describe("mass-delete guard — a file removed from an app that is still there", () => {
  it("is not the app being deleted", () => {
    const apps = ["label-check", "label-check-sol", "marketplace", "mygroomtime", "ai-video-stitch-next"];
    for (const a of apps) {
      mkdirSync(join(syncDir, "workspace", "apps", a), { recursive: true });
      writeFileSync(join(syncDir, "workspace", "apps", a, "index.html"), "<p>still here</p>");
    }
    const porcelain = apps.map((a) => `D  workspace/apps/${a}/.lax-build-run.json`).join("\n");
    expect(unauthorizedDeletes(porcelain, syncDir)).toEqual([]);
    expect(aborts(porcelain, syncDir)).toBe(false);
  });

  it("while an app whose folder is gone still counts", () => {
    mkdirSync(join(syncDir, "workspace", "apps", "kept"), { recursive: true });
    writeFileSync(join(syncDir, "workspace", "apps", "kept", "index.html"), "x");
    const porcelain = [deletedApp("kept"), deletedApp("gone-1"), deletedApp("gone-2"), deletedApp("gone-3")].join("\n");
    expect(unauthorizedDeletes(porcelain, syncDir).sort()).toEqual(["gone-1", "gone-2", "gone-3"]);
  });
});

describe("mass-delete guard — tombstone authorization is existence, not staging", () => {
  it("REGRESSION: an already-tracked tombstone (staged M) still authorizes its deletion", () => {
    // The exact live failure. Four apps deleted through the UI, each with a
    // tombstone committed by an earlier cycle and re-stamped by this one.
    const apps = ["dolphin-calculator", "eagle-todo", "expense-tracker", "funding-scanner"];
    const porcelain = [
      ...apps.map(deletedApp),
      ...apps.map(a => `M  .tombstones/${a}.json`),
    ].join("\n");
    apps.forEach(tombstone);

    expect(unauthorizedDeletes(porcelain, syncDir)).toEqual([]);
    expect(aborts(porcelain, syncDir)).toBe(false);
  });

  it("a tombstone absent from porcelain entirely (tracked, unchanged) still authorizes", () => {
    // Deletion staged this cycle, tombstone committed long ago and untouched —
    // so it never appears in `git status` at all.
    const apps = ["alpha", "beta", "gamma"];
    const porcelain = apps.map(deletedApp).join("\n");
    apps.forEach(tombstone);

    expect(aborts(porcelain, syncDir)).toBe(false);
  });

  it("a freshly-added tombstone still authorizes (the original path keeps working)", () => {
    const apps = ["weather-app", "wod-test", "dice-roller"];
    const porcelain = [
      ...apps.map(deletedApp),
      ...apps.map(a => `A  .tombstones/${a}.json`),
    ].join("\n");
    apps.forEach(tombstone);

    expect(aborts(porcelain, syncDir)).toBe(false);
  });

  it("mixed M and A tombstones in one push all authorize", () => {
    // The user's real push: 8 apps with new tombstones + 4 with re-stamped ones.
    const fresh = ["weather-app", "wod-test", "dino-todo", "goon-schedule"];
    const restamped = ["dolphin-calculator", "eagle-todo", "expense-tracker", "funding-scanner"];
    const porcelain = [
      ...[...fresh, ...restamped].map(deletedApp),
      ...fresh.map(a => `A  .tombstones/${a}.json`),
      ...restamped.map(a => `M  .tombstones/${a}.json`),
    ].join("\n");
    [...fresh, ...restamped].forEach(tombstone);

    expect(aborts(porcelain, syncDir)).toBe(false);
  });
});

describe("mass-delete guard — still catches genuinely unauthorized deletions", () => {
  it("aborts when apps are deleted with no tombstone on disk", () => {
    // The 2026-05-05 failure this guard exists for: a stale clone pruning
    // apps that belong to other machines, nothing authorizing it.
    const apps = ["alpha", "beta", "gamma", "delta"];
    const porcelain = apps.map(deletedApp).join("\n");

    expect(unauthorizedDeletes(porcelain, syncDir).sort()).toEqual([...apps].sort());
    expect(aborts(porcelain, syncDir)).toBe(true);
  });

  it("a tombstone staged for DELETION grants nothing — it is gone from disk", () => {
    // Resurrection clears tombstones. If a clone were both clearing tombstones
    // and pruning the app trees, that must still abort.
    const apps = ["alpha", "beta", "gamma"];
    const porcelain = [
      ...apps.map(deletedApp),
      ...apps.map(a => `D  .tombstones/${a}.json`),
    ].join("\n");
    // Deliberately do NOT create the files — staged D means absent on disk.

    expect(aborts(porcelain, syncDir)).toBe(true);
  });

  it("tombstones for OTHER apps do not authorize an untombstoned deletion", () => {
    const porcelain = ["alpha", "beta", "gamma"].map(deletedApp).join("\n");
    ["unrelated-one", "unrelated-two", "unrelated-three"].forEach(tombstone);

    expect(unauthorizedDeletes(porcelain, syncDir).sort()).toEqual(["alpha", "beta", "gamma"]);
    expect(aborts(porcelain, syncDir)).toBe(true);
  });

  it("stays under threshold for one or two untombstoned deletions", () => {
    const porcelain = [deletedApp("alpha"), deletedApp("beta")].join("\n");
    expect(unauthorizedDeletes(porcelain, syncDir)).toHaveLength(2);
    expect(aborts(porcelain, syncDir)).toBe(false);
  });

  it("counts apps, not files — one app losing 50 files is a single deletion", () => {
    const porcelain = Array.from({ length: 50 }, (_, i) =>
      `D  workspace/apps/wod-test/assets/file-${i}.svg`).join("\n");
    expect(unauthorizedDeletes(porcelain, syncDir)).toEqual(["wod-test"]);
    expect(aborts(porcelain, syncDir)).toBe(false);
  });
});

describe("mass-delete guard — edge cases", () => {
  it("missing tombstones dir behaves as zero authorization, not a throw", () => {
    const porcelain = ["alpha", "beta", "gamma"].map(deletedApp).join("\n");
    expect(existsSync(tombstonesDir)).toBe(false);
    expect(() => unauthorizedDeletes(porcelain, syncDir)).not.toThrow();
    expect(aborts(porcelain, syncDir)).toBe(true);
  });

  it("ignores non-.json entries in the tombstones dir", () => {
    mkdirSync(tombstonesDir, { recursive: true });
    writeFileSync(join(tombstonesDir, "alpha"), "not a tombstone");
    writeFileSync(join(tombstonesDir, "beta.txt"), "wrong extension");
    tombstone("gamma");
    const porcelain = ["alpha", "beta", "gamma"].map(deletedApp).join("\n");
    expect(unauthorizedDeletes(porcelain, syncDir).sort()).toEqual(["alpha", "beta"]);
  });

  it("modifications and additions under workspace/apps are not deletions", () => {
    const porcelain = [
      "M  workspace/apps/merchhelm/index.html",
      "A  workspace/apps/truckfinder/app.js",
      "?? workspace/apps/newthing/index.html",
    ].join("\n");
    expect(unauthorizedDeletes(porcelain, syncDir)).toEqual([]);
  });

  it("a deleted file directly under workspace/apps (not in an app dir) is ignored", () => {
    // Only top-level app DIRECTORIES are tombstonable units.
    const porcelain = "D  workspace/apps/README.md";
    expect(unauthorizedDeletes(porcelain, syncDir)).toEqual([]);
  });

  it("empty porcelain yields no deletions", () => {
    expect(unauthorizedDeletes("", syncDir)).toEqual([]);
  });
});

// The cases above judge the rule. These run the push that has to obey it, on a
// real sync repository whose origin is a bare one on disk: a stale or wiped
// computer whose sync repo lost other computers' apps must not commit or send
// those deletions.
describe("AgentSync.push — obeys the mass-delete guard", () => {
  const KEPT = "kept-app";
  const lost = Array.from({ length: ABORT_THRESHOLD }, (_, i) => `other-computer-app-${i + 1}`);

  let root = "";
  let repo = "";
  let origin = "";
  let workspace = "";
  let sync: AgentSync;
  let savedConfig: LAXConfig | null = null;

  const git = (cwd: string, ...args: string[]): string => {
    expectInTemp(cwd);
    return execFileSync("git", args, { cwd, encoding: "utf-8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
  };
  const remoteHead = (): string => git(origin, "rev-parse", "main");
  const remoteApps = (): string[] => git(origin, "ls-tree", "--name-only", "main:workspace/apps").split("\n").sort();
  const loseFromSyncRepo = (names: string[]): void => {
    for (const name of names) rmSync(join(repo, "workspace", "apps", name), { recursive: true });
  };

  function expectInTemp(path: string): void {
    const real = existsSync(path) ? realpathSync.native(path) : path;
    const rel = relative(realpathSync.native(tmpdir()), real);
    expect(rel !== "" && !rel.startsWith("..") && !isAbsolute(rel), `${path} must be under the OS temp folder`).toBe(true);
  }

  beforeEach(() => {
    // A push copies the user's data and sends it: before anything runs, every
    // place it resolves is a throwaway one, and no git variable points the
    // commands below at another repository.
    for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) expect(process.env[name], name).toBeUndefined();
    for (const path of [homedir(), getLaxDir(), settingsPath()]) expectInTemp(path);

    root = mkdtempSync(join(tmpdir(), "sync-guard-push-"));
    const dataDir = join(root, "data");
    repo = join(dataDir, "sync-repo");
    origin = join(root, "origin.git");
    workspace = join(root, "app", "workspace");
    for (const dir of [repo, origin, workspace]) mkdirSync(dir, { recursive: true });

    savedConfig = getRuntimeConfig();
    setRuntimeConfig({ ...savedConfig, workspace, localOnlyMode: false });
    for (const path of [dataDir, repo, origin, workspaceRoot()]) expectInTemp(path);

    git(origin, "init", "-q", "--bare", "-b", "main");
    git(repo, "init", "-q", "-b", "main");
    for (const name of [...lost, KEPT]) {
      mkdirSync(join(repo, "workspace", "apps", name), { recursive: true });
      writeFileSync(join(repo, "workspace", "apps", name, "index.html"), `<h1>${name}</h1>\n`);
    }
    git(repo, "add", "-A");
    git(repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "apps from another computer");
    git(repo, "remote", "add", "origin", origin);
    git(repo, "push", "-q", "origin", "main");
    expectInTemp(git(repo, "rev-parse", "--absolute-git-dir"));
    expect(git(repo, "remote", "get-url", "--push", "--all", "origin")).toBe(origin);

    writeFileSync(join(dataDir, "sync-config.json"), JSON.stringify({ enabled: true, repoUrl: origin, syncWorkspace: true }));
    // No token exists here, and init() refuses to sync without one. What it
    // would set up (the repository and its origin) is what was made above.
    sync = new AgentSync(dataDir, () => undefined);
    vi.spyOn(sync, "init").mockResolvedValue(true);
  }, 30_000);

  afterEach(async () => {
    if (savedConfig) setRuntimeConfig(savedConfig);
    savedConfig = null;
    if (root) await removeTestRoot(root);
    root = "";
  });

  it("refuses to push apps lost with no tombstone: nothing is committed, nothing reaches the remote", async () => {
    const head = git(repo, "rev-parse", "HEAD");
    const sent = remoteHead();
    loseFromSyncRepo(lost);

    const result = await sync.push();

    expect(result.success).toBe(false);
    for (const name of lost) expect(result.message).toContain(name);
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    expect(remoteHead()).toBe(sent);
    expect(remoteApps()).toEqual([KEPT, ...lost].sort());
  }, 60_000);

  it("refuses the same for names git quotes, and for apps whose files match an app being added", async () => {
    const names = ["my app 1", "my app 2", "caf\u00e9 app"];
    for (const name of names) {
      mkdirSync(join(repo, "workspace", "apps", name), { recursive: true });
      writeFileSync(join(repo, "workspace", "apps", name, "index.html"), `<h1>${name}, long enough to be matched as a rename</h1>\n`);
    }
    git(repo, "add", "-A");
    git(repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "more apps");
    git(repo, "push", "-q", "origin", "main");
    const sent = remoteHead();
    // Each lost app's page turns up in a new app here, which git calls a move.
    names.forEach((name, i) => {
      mkdirSync(join(workspace, "apps", `new-${i}`), { recursive: true });
      writeFileSync(join(workspace, "apps", `new-${i}`, "index.html"), `<h1>${name}, long enough to be matched as a rename</h1>\n`);
    });
    loseFromSyncRepo(names);

    const result = await sync.push();

    expect(result.success, result.message).toBe(false);
    for (const name of names) expect(result.message).toContain(name);
    expect(remoteHead()).toBe(sent);
  }, 60_000);

  it("pushes the same deletions when each has a tombstone", async () => {
    loseFromSyncRepo(lost);
    mkdirSync(join(repo, ".tombstones"));
    for (const name of lost) writeFileSync(join(repo, ".tombstones", `${name}.json`), JSON.stringify({ name }));

    const result = await sync.push();

    expect(result, result.message).toMatchObject({ success: true });
    expect(remoteApps()).toEqual([KEPT]);
    expect(remoteHead()).toBe(git(repo, "rev-parse", "HEAD"));
  }, 60_000);

  it("pushes one fewer unauthorized deletion than the threshold", async () => {
    const [survivor, ...few] = lost;
    loseFromSyncRepo(few);

    const result = await sync.push();

    expect(result, result.message).toMatchObject({ success: true });
    expect(remoteApps()).toEqual([KEPT, survivor].sort());
  }, 60_000);

  it("pushes a new app when nothing is deleted", async () => {
    mkdirSync(join(workspace, "apps", "new-here"), { recursive: true });
    writeFileSync(join(workspace, "apps", "new-here", "index.html"), "<p>made on this computer</p>\n");

    const result = await sync.push();

    expect(result, result.message).toMatchObject({ success: true });
    expect(remoteApps()).toEqual([KEPT, "new-here", ...lost].sort());
  }, 60_000);

  /** This computer has the apps and has pushed them; `lost` are among them. */
  async function pushedFromHere(): Promise<void> {
    for (const name of [...lost, KEPT]) {
      mkdirSync(join(workspace, "apps", name), { recursive: true });
      writeFileSync(join(workspace, "apps", name, "index.html"), `<h1>${name}</h1>\n`);
    }
    expect(await sync.push()).toMatchObject({ success: true });
  }
  const here = (name: string): boolean => existsSync(join(workspace, "apps", name, "index.html"));

  it("a workspace emptied since the last push deletes nothing from the remote, says so, and fills back in on the next pull", async () => {
    await pushedFromHere();
    rmSync(join(workspace, "apps"), { recursive: true });
    mkdirSync(join(workspace, "apps"));

    const result = await sync.push();

    expect(result).toMatchObject({ success: true });
    for (const name of [...lost, KEPT]) expect(result.message).toContain(name);
    expect(remoteApps()).toEqual([KEPT, ...lost].sort());
    expect(existsSync(join(repo, ".tombstones"))).toBe(false);

    expect(await sync.pull()).toMatchObject({ success: true });
    for (const name of [...lost, KEPT]) expect(here(name), name).toBe(true);
  }, 60_000);

  it("a pull that runs before the push fills an emptied workspace back in too", async () => {
    await pushedFromHere();
    rmSync(join(workspace, "apps"), { recursive: true });

    expect(await sync.pull()).toMatchObject({ success: true });

    for (const name of [...lost, KEPT]) expect(here(name), name).toBe(true);
    expect(await sync.push()).toMatchObject({ success: true });
    expect(remoteApps()).toEqual([KEPT, ...lost].sort());
  }, 60_000);

  it("the same apps deleted in the app, each leaving its tombstone, are deleted from the remote and stay deleted", async () => {
    await pushedFromHere();
    for (const name of lost) {
      rmSync(join(workspace, "apps", name), { recursive: true });
      tombstoneAppEagerly(repo, name);
    }

    expect(await sync.pull()).toMatchObject({ success: true });
    for (const name of lost) expect(here(name), name).toBe(false);
    expect(await sync.push()).toEqual({ success: true, message: "Synced" });
    expect(remoteApps()).toEqual([KEPT]);
    expect(await sync.pull()).toMatchObject({ success: true });
    for (const name of lost) expect(here(name), name).toBe(false);
  }, 60_000);

  it("an app deleted and built again under its name survives the pull that comes before the next push", async () => {
    await pushedFromHere();
    const [app] = lost;
    rmSync(join(workspace, "apps", app), { recursive: true });
    tombstoneAppEagerly(repo, app);
    mkdirSync(join(workspace, "apps", app));
    const page = join(workspace, "apps", app, "index.html");
    writeFileSync(page, "<h1>rebuilt</h1>\n");
    const later = new Date(Date.now() + 1_000);
    utimesSync(page, later, later);

    expect(await sync.pull()).toMatchObject({ success: true });
    expect(readFileSync(page, "utf-8")).toBe("<h1>rebuilt</h1>\n");

    expect(await sync.push()).toMatchObject({ success: true });
    expect(git(origin, "show", `main:workspace/apps/${app}/index.html`)).toBe("<h1>rebuilt</h1>");
    expect(existsSync(join(repo, ".tombstones", `${app}.json`))).toBe(false);
  }, 60_000);
});
