// Regression: every update touching desktop/src forced a double boot —
// reconcile rebuilt desktop/dist and relaunched even when a gated update had
// already pre-built it. The fix routes that decision through desktopDistIsFresh
// (mtime: dist newer than every src .ts), so reconcile skips the rebuild AND
// the relaunch when the loaded main process is already current. The dangerous
// direction is a FALSE-fresh: it would skip a real rebuild and boot stale
// main-process code — so the boundary is pinned both ways here against real
// files and explicit mtimes (no mocks; the bug lives in the mtime walk).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverDistIsFresh, serverBuildIgnores, desktopDistIsFresh, currentGitHead } from "../desktop/src/dist-freshness";

const OLD = new Date("2026-01-01T00:00:00Z");
const NEW = new Date("2026-01-01T01:00:00Z");

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lax-freshness-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeAt(path: string, time: Date): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "x");
  utimesSync(path, time, time);
}

describe("desktopDistIsFresh", () => {
  const distMain = () => join(root, "desktop", "dist", "main.js");
  const src = (...p: string[]) => join(root, "desktop", "src", ...p);

  it("is fresh when dist/main.js is newer than every src .ts", async () => {
    writeAt(src("main.ts"), OLD);
    writeAt(src("ipc", "handlers.ts"), OLD);
    writeAt(distMain(), NEW);
    await expect(desktopDistIsFresh(root)).resolves.toBe(true);
  });

  it("is STALE when any src .ts (even nested) is newer than dist — the relaunch case", async () => {
    writeAt(src("main.ts"), OLD);
    writeAt(distMain(), NEW);
    writeAt(src("ipc", "handlers.ts"), new Date("2026-01-01T02:00:00Z"));
    await expect(desktopDistIsFresh(root)).resolves.toBe(false);
  });

  it("is stale when dist/main.js is missing", async () => {
    writeAt(src("main.ts"), OLD);
    await expect(desktopDistIsFresh(root)).resolves.toBe(false);
  });

  it("ignores non-.ts files newer than dist", async () => {
    writeAt(src("main.ts"), OLD);
    writeAt(distMain(), NEW);
    writeAt(src("notes.md"), new Date("2026-01-01T03:00:00Z"));
    await expect(desktopDistIsFresh(root)).resolves.toBe(true);
  });
});

describe("serverDistIsFresh (shared walk did not regress in the refactor)", () => {
  it("fresh vs stale by dist/index.js mtime", async () => {
    writeAt(join(root, "src", "index.ts"), OLD);
    writeAt(join(root, "dist", "index.js"), NEW);
    await expect(serverDistIsFresh(root)).resolves.toBe(true);

    utimesSync(join(root, "src", "index.ts"), new Date("2026-01-01T04:00:00Z"), new Date("2026-01-01T04:00:00Z"));
    await expect(serverDistIsFresh(root)).resolves.toBe(false);
  });
});

// Sets up a fake git checkout with HEAD resolving to `sha`, and stamps
// dist/.builtref with `builtSha` (omit to leave dist unstamped).
function fakeGit(sha: string, builtSha?: string, packed = false): void {
  const gitDir = join(root, ".git");
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  if (packed) {
    writeFileSync(join(gitDir, "packed-refs"), `# pack-refs with: peeled fully-peeled sorted\n${sha} refs/heads/main\n`);
  } else {
    mkdirSync(join(gitDir, "refs", "heads"), { recursive: true });
    writeFileSync(join(gitDir, "refs", "heads", "main"), sha + "\n");
  }
  if (builtSha !== undefined) {
    mkdirSync(join(root, "dist"), { recursive: true });
    writeFileSync(join(root, "dist", ".builtref"), builtSha + "\n");
  }
}

describe("git-HEAD stamp — catches a pull the mtime sweep misses", () => {
  const SHA_A = "a".repeat(40);
  const SHA_B = "b".repeat(40);

  // Baseline for all cases: dist is mtime-fresh, so the git stamp is the only
  // thing that can flip the verdict.
  beforeEach(() => {
    writeAt(join(root, "src", "index.ts"), OLD);
    writeAt(join(root, "dist", "index.js"), NEW);
  });

  it("fresh when the stamped commit equals HEAD", async () => {
    fakeGit(SHA_A, SHA_A);
    await expect(serverDistIsFresh(root)).resolves.toBe(true);
  });

  it("STALE when HEAD moved past the stamp (the git pull that didn't show up)", async () => {
    fakeGit(SHA_B, SHA_A); // built from A, now on B
    await expect(serverDistIsFresh(root)).resolves.toBe(false);
  });

  it("defers to mtime (fresh) when dist carries no stamp — no regression for deployed dist", async () => {
    fakeGit(SHA_A); // .git present, but no dist/.builtref
    await expect(serverDistIsFresh(root)).resolves.toBe(true);
  });

  it("defers to mtime when there is no .git (the installed-app / OTA case)", async () => {
    // no fakeGit() call → no .git; a stray stamp must not engage the check
    writeFileSync(join(root, "dist", ".builtref"), SHA_B + "\n");
    await expect(serverDistIsFresh(root)).resolves.toBe(true);
  });

  it("can only ADD staleness: an mtime-STALE dist stays stale regardless of a matching stamp", async () => {
    utimesSync(join(root, "src", "index.ts"), new Date("2026-01-01T05:00:00Z"), new Date("2026-01-01T05:00:00Z"));
    fakeGit(SHA_A, SHA_A); // stamp matches HEAD, but src is newer than dist
    await expect(serverDistIsFresh(root)).resolves.toBe(false);
  });
});

// A dev checkout takes commits all day that never touch the build (docs, CI,
// tests, the desktop app). The exact-commit stamp sent every launch after one
// of them through tsx, seconds slower, with identical code (2026-12-02). Real
// git here: the answer comes from `git diff` between the stamp and HEAD.
describe("git-HEAD stamp — a commit the server build never reads keeps dist current", () => {
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "-C", root, ...args], { encoding: "utf-8" }).trim();
  const commitFile = (path: string, body = "x") => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), body);
    git("add", "-A");
    git("commit", "-q", "-m", `touch ${path}`);
  };
  /** Build: dist newer than every source, stamped with the commit it came from. */
  const build = () => {
    writeAt(join(root, "dist", "index.js"), new Date(Date.now() + 60_000));
    writeFileSync(join(root, "dist", ".builtref"), git("rev-parse", "HEAD") + "\n");
  };

  beforeEach(() => {
    git("init", "-q", "-b", "main");
    writeFileSync(join(root, ".gitignore"), "dist/\n");
    commitFile("src/index.ts");
    build();
  });

  it("stays fresh after commits to docs, CI, tests, the desktop app, public/ and config/", async () => {
    for (const path of ["docs/guide.md", ".github/workflows/ci.yml", "test/a.test.ts", "src/x.test.ts", "desktop/src/main.ts", "public/app.html", "config/system-prompt.md", "README.md"]) {
      commitFile(path);
    }
    await expect(serverDistIsFresh(root)).resolves.toBe(true);
  });

  it("is STALE once a commit changes server source, even if a later one only touched docs", async () => {
    commitFile("src/tools/thing.ts");
    commitFile("docs/guide.md");
    writeAt(join(root, "src", "tools", "thing.ts"), OLD); // mtime alone would call it fresh
    await expect(serverDistIsFresh(root)).resolves.toBe(false);
  });

  it("is STALE after a change to a build input outside src/ (dependencies)", async () => {
    commitFile("package.json", "{}");
    await expect(serverDistIsFresh(root)).resolves.toBe(false);
  });

  it("is STALE when the stamp names a commit git does not have", async () => {
    writeFileSync(join(root, "dist", ".builtref"), "f".repeat(40) + "\n");
    commitFile("docs/guide.md");
    await expect(serverDistIsFresh(root)).resolves.toBe(false);
  });

  it("is STALE when the stamp is not a commit id at all, and never hands it to git", async () => {
    writeFileSync(join(root, "dist", ".builtref"), "--output=/tmp/x\n");
    commitFile("docs/guide.md");
    await expect(serverDistIsFresh(root)).resolves.toBe(false);
  });
});

describe("serverBuildIgnores", () => {
  it("names what the build never reads, and nothing it does", () => {
    for (const p of ["docs/a.md", ".github/x.yml", "test/a.test.ts", "src/a.test.ts", "desktop/src/main.ts", "installer/x.nsi", "public/app.js", "config/agent-rules.md", "AGENTS.md"]) {
      expect(serverBuildIgnores(p)).toBe(true);
    }
    for (const p of ["src/index.ts", "src/a.test-helper.ts", "package.json", "package-lock.json", "tsconfig.json", "scripts/tsc.mjs", "packages/arikernel/src/x.ts", "src/protocols/bundled/x/SKILL.md.txt"]) {
      expect(serverBuildIgnores(p)).toBe(false);
    }
  });
});

describe("currentGitHead", () => {
  const SHA = "c".repeat(40);
  it("resolves a loose ref via HEAD", () => {
    fakeGit(SHA);
    expect(currentGitHead(root)).toBe(SHA);
  });
  it("resolves a packed ref when the loose file is absent", () => {
    fakeGit(SHA, undefined, /* packed */ true);
    expect(currentGitHead(root)).toBe(SHA);
  });
  it("returns a detached-HEAD sha directly", () => {
    mkdirSync(join(root, ".git"), { recursive: true });
    writeFileSync(join(root, ".git", "HEAD"), SHA + "\n");
    expect(currentGitHead(root)).toBe(SHA);
  });
  it("returns null when not a git checkout", () => {
    expect(currentGitHead(root)).toBeNull();
  });
});
