// SV-10: the workspace mirror used to walk the entire tree with
// readdirSync/readFileSync/writeFileSync on the event-loop thread inside every
// push(). A heartbeat firing mid-turn then stalled all HTTP/streaming for the
// copy's whole duration. mirrorDir is now async (fs/promises) so it yields the
// loop between file operations. These invariants would fail on the old
// synchronous implementation (which returned void and never yielded).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { mirrorDir, pruneUnsyncedEntries, pullDir } from "./mirror.js";

describe("mirrorDir (async, non-blocking workspace copy)", () => {
  let root: string;
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  it("yields the event loop during the copy instead of blocking it, and still mirrors files", async () => {
    root = mkdtempSync(join(tmpdir(), "lax-mirror-"));
    const src = join(root, "src");
    const dest = join(root, "dest");
    mkdirSync(src, { recursive: true });
    for (let i = 0; i < 25; i++) writeFileSync(join(src, `f${i}.md`), `content ${i}`);

    // Start the copy, then race its completion against a task queued on the
    // event loop's check phase. On the old synchronous mirror the walk ran to
    // completion before control ever returned, so the setImmediate task could
    // not fire first (and mirrorDir returned void, so `.then` would throw). The
    // async walk suspends on its first await, so the loop is serviced mid-copy.
    const pending = mirrorDir(src, dest, /* additiveOnly */ true);
    const winner = await Promise.race([
      pending.then(() => "copy-finished"),
      new Promise<string>((resolve) => setImmediate(() => resolve("event-loop-serviced"))),
    ]);
    expect(winner).toBe("event-loop-serviced");

    // And correctness is preserved: every syncable file is copied verbatim.
    await pending;
    for (let i = 0; i < 25; i++) {
      expect(readFileSync(join(dest, `f${i}.md`), "utf-8")).toBe(`content ${i}`);
    }
  });

  // 2026-07-22 live failure: container worktrees under workspace/.worktrees
  // carried a .pnpm-store with a materialized workspace→workspace recursion;
  // ~4 GB of it mirrored into sync-repo and every git command there died on
  // Windows path-length limits, wedging sync. These invariants pin the fix.
  it("never copies tooling-state dirs (.worktrees, .pnpm-store) into the mirror", async () => {
    root = mkdtempSync(join(tmpdir(), "lax-mirror-"));
    const src = join(root, "src");
    const dest = join(root, "dest");
    mkdirSync(join(src, ".worktrees", "c4"), { recursive: true });
    writeFileSync(join(src, ".worktrees", "c4", "junk.md"), "junk");
    mkdirSync(join(src, ".pnpm-store", "v11"), { recursive: true });
    writeFileSync(join(src, ".pnpm-store", "v11", "index.json"), "{}");
    writeFileSync(join(src, "real.md"), "real");

    await mirrorDir(src, dest, /* additiveOnly */ true);
    expect(readFileSync(join(dest, "real.md"), "utf-8")).toBe("real");
    expect(existsSync(join(dest, ".worktrees"))).toBe(false);
    expect(existsSync(join(dest, ".pnpm-store"))).toBe(false);
  });

  it("never follows symlinks — a directory loop must not materialize in dest", async () => {
    root = mkdtempSync(join(tmpdir(), "lax-mirror-"));
    const src = join(root, "src");
    const dest = join(root, "dest");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "keep.md"), "keep");
    try {
      // A link pointing back at src's own parent: following it recurses forever.
      symlinkSync(root, join(src, "loop"), "junction");
    } catch {
      return; // symlink creation needs privileges this runner lacks — nothing to pin
    }

    await mirrorDir(src, dest, /* additiveOnly */ true);
    expect(readFileSync(join(dest, "keep.md"), "utf-8")).toBe("keep");
    expect(existsSync(join(dest, "loop"))).toBe(false);
  });

  it("skips entries whose destination path exceeds the git-safe length limit", async () => {
    root = mkdtempSync(join(tmpdir(), "lax-mirror-"));
    const src = join(root, "src");
    const dest = join(root, "dest");
    // Deep chain of 30-char segments: shallow levels fit under the 240-char
    // dest cap, deep ones cross it and must be pruned.
    const seg = "a".repeat(30);
    let deep = src;
    for (let i = 0; i < 12; i++) { deep = join(deep, seg); }
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, "too-deep.md"), "unreachable by git");
    writeFileSync(join(src, "shallow.md"), "fine");

    await mirrorDir(src, dest, /* additiveOnly */ true);
    expect(readFileSync(join(dest, "shallow.md"), "utf-8")).toBe("fine");
    // Walk the copied chain: it must stop before the 240-char boundary.
    let copied = join(dest, seg);
    let depth = 0;
    while (existsSync(copied)) { depth++; copied = join(copied, seg); }
    expect(depth).toBeLessThan(12);
    expect((join(dest, ...Array(depth + 1).fill(seg))).length).toBeGreaterThan(240);
  });

  it("pullDir applies the same skip rules and never deletes local dirs it skipped", async () => {
    root = mkdtempSync(join(tmpdir(), "lax-mirror-"));
    const src = join(root, "sync-repo-ws");
    const dest = join(root, "workspace");
    // A poisoned sync-repo (written by a machine running pre-guard code).
    mkdirSync(join(src, ".worktrees", "c4"), { recursive: true });
    writeFileSync(join(src, ".worktrees", "c4", "junk.md"), "junk");
    writeFileSync(join(src, "real.md"), "real");
    // Local workspace already has its own .worktrees — must survive even in
    // legacy destructive mode, since "skipped" must never read as "deleted".
    mkdirSync(join(dest, ".worktrees", "local"), { recursive: true });
    writeFileSync(join(dest, ".worktrees", "local", "mine.md"), "mine");

    await pullDir(src, dest, /* additiveOnly */ false);
    expect(readFileSync(join(dest, "real.md"), "utf-8")).toBe("real");
    expect(existsSync(join(dest, ".worktrees", "c4"))).toBe(false);
    expect(readFileSync(join(dest, ".worktrees", "local", "mine.md"), "utf-8")).toBe("mine");
  });
});

// A name added to SKIP_DIRS only stops future copying: the workspace push is
// additive, so 16,452 files already mirrored under a venv's site-packages
// stayed put and kept getting re-hashed by every `git add`.
describe("pruneUnsyncedEntries", () => {
  let root: string;
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  it("removes already-mirrored trees the skip list now excludes", async () => {
    root = mkdtempSync(join(tmpdir(), "lax-prune-"));
    mkdirSync(join(root, "voice", "venv-x", "Lib", "site-packages", "numpy"), { recursive: true });
    writeFileSync(join(root, "voice", "venv-x", "Lib", "site-packages", "numpy", "core.py"), "x");
    mkdirSync(join(root, "voice", "notes"), { recursive: true });
    writeFileSync(join(root, "voice", "notes", "take.txt"), "keep me");

    const removed = await pruneUnsyncedEntries(root);

    expect(existsSync(join(root, "voice", "venv-x", "Lib", "site-packages"))).toBe(false);
    expect(readFileSync(join(root, "voice", "notes", "take.txt"), "utf-8")).toBe("keep me");
    expect(removed).toHaveLength(1);
  });

  it("is idempotent and leaves a clean mirror untouched", async () => {
    root = mkdtempSync(join(tmpdir(), "lax-prune-"));
    mkdirSync(join(root, "app"), { recursive: true });
    writeFileSync(join(root, "app", "index.html"), "<p>hi</p>");

    expect(await pruneUnsyncedEntries(root)).toEqual([]);
    expect(existsSync(join(root, "app", "index.html"))).toBe(true);
  });
});

// One app's `.local` scratch folder held a copy of its installed dependencies
// under a name the node_modules rule never matched: 8,137 of the mirror's
// 22,131 files (2026-11-28).
describe("a project's .local scratch folder is never synced", () => {
  let root: string;
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  function app(dir: string): void {
    mkdirSync(join(dir, "apps", "label", ".local", "baseline-deps", "react"), { recursive: true });
    writeFileSync(join(dir, "apps", "label", ".local", "baseline-deps", "react", "index.js"), "x");
    writeFileSync(join(dir, "apps", "label", ".local", "before.txt"), "x");
    mkdirSync(join(dir, "apps", "label", ".diagnostic", ".local"), { recursive: true });
    writeFileSync(join(dir, "apps", "label", ".diagnostic", ".local", "archive.json"), "{}");
    writeFileSync(join(dir, "apps", "label", ".diagnostic", "report.md"), "kept");
    mkdirSync(join(dir, "apps", "label", ".github", "workflows"), { recursive: true });
    writeFileSync(join(dir, "apps", "label", ".github", "workflows", "ci.yml"), "on: push");
    writeFileSync(join(dir, "apps", "label", "local.md"), "a file, not the folder");
    writeFileSync(join(dir, "apps", "label", "README.md"), "mine");
  }
  const kept = [["README.md"], ["local.md"], [".github", "workflows", "ci.yml"], [".diagnostic", "report.md"]];
  const skipped = [[".local"], [".diagnostic", ".local"]];

  it("a push copies the app and its other hidden folders, and leaves .local behind at any depth", async () => {
    root = mkdtempSync(join(tmpdir(), "lax-dotlocal-"));
    app(join(root, "ws"));
    await mirrorDir(join(root, "ws"), join(root, "mirror"), /* additiveOnly */ true);
    for (const p of kept) expect(existsSync(join(root, "mirror", "apps", "label", ...p)), p.join("/")).toBe(true);
    for (const p of skipped) expect(existsSync(join(root, "mirror", "apps", "label", ...p)), p.join("/")).toBe(false);
  });

  it("the copies already in the mirror are dropped, and nothing else is", async () => {
    root = mkdtempSync(join(tmpdir(), "lax-dotlocal-"));
    app(join(root, "mirror"));
    const removed = await pruneUnsyncedEntries(join(root, "mirror"));
    expect(removed.map((p) => p.replace(/\\/g, "/")).sort()).toEqual(["apps/label/.diagnostic/.local", "apps/label/.local"]);
    for (const p of kept) expect(existsSync(join(root, "mirror", "apps", "label", ...p)), p.join("/")).toBe(true);
  });

  it("a pull from a mirror that still has one does not bring it in, and keeps this machine's own", async () => {
    root = mkdtempSync(join(tmpdir(), "lax-dotlocal-"));
    app(join(root, "mirror"));
    mkdirSync(join(root, "ws", "apps", "label", ".local"), { recursive: true });
    writeFileSync(join(root, "ws", "apps", "label", ".local", "mine.txt"), "this machine's scratch");
    await pullDir(join(root, "mirror"), join(root, "ws"), /* additiveOnly */ true);
    expect(readFileSync(join(root, "ws", "apps", "label", "README.md"), "utf-8")).toBe("mine");
    expect(existsSync(join(root, "ws", "apps", "label", ".local", "before.txt"))).toBe(false);
    expect(readFileSync(join(root, "ws", "apps", "label", ".local", "mine.txt"), "utf-8")).toBe("this machine's scratch");
  });
});

// A build's run record rode the additive workspace push while the build ran,
// stayed in the sync repo after the build cleared it, and every startup pull
// wrote it back: label-check's finished build read "running, chunk 10" a day
// later (2026-11-24). The engine's own files never cross machines.
describe("the build engine's own files are never synced", () => {
  let root: string;
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  function project(dir: string): void {
    mkdirSync(join(dir, "apps", "label-check", ".skeptic", "src"), { recursive: true });
    writeFileSync(join(dir, "apps", "label-check", ".lax-build-run.json"), '{"phase":"running"}');
    writeFileSync(join(dir, "apps", "label-check", ".lax-build-history.json"), "{}");
    writeFileSync(join(dir, "apps", "label-check", ".lax-preflight-echo.txt"), "x");
    writeFileSync(join(dir, "apps", "label-check", ".primal-build-state.json"), "{}");
    writeFileSync(join(dir, "apps", "label-check", ".skeptic", "src", "probe.ts"), "x");
    writeFileSync(join(dir, "apps", "label-check", ".lax-launch.json"), "{}");
    writeFileSync(join(dir, "apps", "label-check", "README.md"), "mine");
  }
  const engineFiles = [".lax-build-run.json", ".lax-build-history.json", ".lax-preflight-echo.txt", ".primal-build-state.json", ".skeptic"];

  it("a push leaves them out of the mirror", async () => {
    root = mkdtempSync(join(tmpdir(), "lax-engine-state-"));
    project(join(root, "ws"));
    await mirrorDir(join(root, "ws"), join(root, "mirror"), true);
    const app = join(root, "mirror", "apps", "label-check");
    for (const f of engineFiles) expect(existsSync(join(app, f)), f).toBe(false);
    expect(existsSync(join(app, ".lax-launch.json"))).toBe(true);
    expect(existsSync(join(app, "README.md"))).toBe(true);
  });

  it("a pull never writes one back, though the project has none and the mirror's is newer", async () => {
    root = mkdtempSync(join(tmpdir(), "lax-engine-state-"));
    project(join(root, "mirror"));
    const local = join(root, "ws", "apps", "label-check");
    mkdirSync(local, { recursive: true });
    await pullDir(join(root, "mirror"), join(root, "ws"), true);
    for (const f of engineFiles) expect(existsSync(join(local, f)), f).toBe(false);
    expect(readFileSync(join(local, "README.md"), "utf-8")).toBe("mine");
  });

  it("copies an earlier push left in the mirror are pruned, and nothing else", async () => {
    root = mkdtempSync(join(tmpdir(), "lax-engine-state-"));
    project(root);
    const removed = await pruneUnsyncedEntries(root);
    const app = join(root, "apps", "label-check");
    for (const f of engineFiles) expect(existsSync(join(app, f)), f).toBe(false);
    expect(removed).toHaveLength(engineFiles.length);
    expect(existsSync(join(app, ".lax-launch.json"))).toBe(true);
    expect(existsSync(join(app, "README.md"))).toBe(true);
  });
});
