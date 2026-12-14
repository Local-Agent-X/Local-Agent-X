/**
 * Tests for the self_edit rollback record (persistence + one-time boot notice).
 *
 * We exercise the parts that don't need a live git repo:
 *   - recordMerge → readLastMerge round-trip
 *   - readLastMerge() returns null when no record exists
 *   - surfaceUnacknowledgedMerge() flips `surfaced` exactly once
 *
 * revertLastMerge runs on a real temp repo below; runRepoBuild and the boot
 * guard need a real build and are exercised by the self_edit sandbox flow.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

let dataDir: string;
let prevDataDir: string | undefined;

beforeEach(() => {
  prevDataDir = process.env.LAX_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), "self-edit-rollback-"));
  process.env.LAX_DATA_DIR = dataDir;
});

afterEach(() => {
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const sample = {
  preSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  postSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  baseBranch: "main",
  repoRoot: "/repo",
  files: 3,
  ts: "2026-05-30T00:00:00.000Z",
};

describe("self-edit-rollback", () => {
  it("round-trips recordMerge → readLastMerge with surfaced=false", async () => {
    const { recordMerge, readLastMerge } = await import("../src/self-edit/rollback.js");
    recordMerge(sample);
    const rec = readLastMerge();
    expect(rec).not.toBeNull();
    expect(rec!.preSha).toBe(sample.preSha);
    expect(rec!.postSha).toBe(sample.postSha);
    expect(rec!.baseBranch).toBe(sample.baseBranch);
    expect(rec!.repoRoot).toBe(sample.repoRoot);
    expect(rec!.files).toBe(sample.files);
    expect(rec!.ts).toBe(sample.ts);
    expect(rec!.surfaced).toBe(false);
  });

  it("readLastMerge() returns null when no record exists", async () => {
    const { readLastMerge } = await import("../src/self-edit/rollback.js");
    expect(readLastMerge()).toBeNull();
  });

  it("surfaceUnacknowledgedMerge() flips surfaced to true exactly once", async () => {
    const { recordMerge, readLastMerge, surfaceUnacknowledgedMerge } =
      await import("../src/self-edit/rollback.js");
    recordMerge(sample);
    surfaceUnacknowledgedMerge();
    expect(readLastMerge()!.surfaced).toBe(true);
    // Idempotent — calling again is a no-op and must not throw.
    expect(() => surfaceUnacknowledgedMerge()).not.toThrow();
    expect(readLastMerge()!.surfaced).toBe(true);
  });

  it("recordMerge starts boot-pending with zero attempts", async () => {
    const { recordMerge, readLastMerge } = await import("../src/self-edit/rollback.js");
    recordMerge(sample);
    const rec = readLastMerge()!;
    expect(rec.bootPending).toBe(true);
    expect(rec.bootAttempts).toBe(0);
  });

  it("persists a pre-landing update fence that the next boot will restore", async () => {
    const { prepareUpdateMerge, readLastMerge } = await import("../src/self-edit/rollback.js");
    prepareUpdateMerge(sample);
    expect(readLastMerge()).toMatchObject({
      preSha: sample.preSha, postSha: sample.postSha,
      bootPending: true, bootAttempts: 1, landingPending: true,
    });
  });

  it("cancels only the matching prepared landing", async () => {
    const { cancelPreparedUpdateMerge, prepareUpdateMerge, readLastMerge } =
      await import("../src/self-edit/rollback.js");
    prepareUpdateMerge(sample);
    cancelPreparedUpdateMerge("c".repeat(40));
    expect(readLastMerge()).not.toBeNull();
    cancelPreparedUpdateMerge(sample.preSha);
    expect(readLastMerge()).toBeNull();
  });

  it("restores the prior recovery record when a prepared update is cancelled", async () => {
    const { cancelPreparedUpdateMerge, prepareUpdateMerge, readLastMerge, recordMerge } =
      await import("../src/self-edit/rollback.js");
    recordMerge(sample);
    const update = { ...sample, preSha: "c".repeat(40), postSha: "d".repeat(40) };
    prepareUpdateMerge(update);
    cancelPreparedUpdateMerge(update.preSha);
    expect(readLastMerge()).toMatchObject({ preSha: sample.preSha, postSha: sample.postSha });
  });

  it("confirmMergeBoot clears the boot-pending flag", async () => {
    const { recordMerge, readLastMerge, confirmMergeBoot } = await import("../src/self-edit/rollback.js");
    recordMerge(sample);
    confirmMergeBoot();
    expect(readLastMerge()!.bootPending).toBe(false);
  });

  it("crashed-merge guard: first boot only records an attempt, second boot reverts", async () => {
    const { recordMerge, readLastMerge, revertPendingMergeIfCrashed } =
      await import("../src/self-edit/rollback.js");
    recordMerge(sample);

    // First boot after the merge: don't revert (it hasn't tried to bind yet) —
    // just record the attempt.
    expect(await revertPendingMergeIfCrashed()).toBeNull();
    expect(readLastMerge()!.bootAttempts).toBe(1);
    expect(readLastMerge()!.bootPending).toBe(true);

    // Second boot still finds it pending → prior attempt never bound → revert.
    // (repoRoot "/repo" doesn't exist, so the git revert fails fast — we assert
    // the guard fired and cleared pending, not the git outcome.)
    const result = await revertPendingMergeIfCrashed();
    expect(result).not.toBeNull();
    expect(readLastMerge()!.bootPending).toBe(false);
  });

  it("crashed-merge guard REFUSES to auto-revert over a dirty working tree", async () => {
    const { recordMerge, readLastMerge, revertPendingMergeIfCrashed } =
      await import("../src/self-edit/rollback.js");

    // Build a real repo: commit a tracked file, then a second "merge" commit.
    const repo = mkdtempSync(join(tmpdir(), "self-edit-rollback-repo-"));
    const g = (cmd: string) => execSync(cmd, { cwd: repo, encoding: "utf-8" });
    g("git init -b main");
    g("git config user.email t@t.t");
    g("git config user.name t");
    const keep = join(repo, "keep.txt");
    writeFileSync(keep, "committed\n");
    g("git add -A");
    g('git commit -m base');
    const preSha = g("git rev-parse HEAD").trim();
    writeFileSync(keep, "committed\nmerge-line\n");
    g("git add -A");
    g('git commit -m merge');
    const postSha = g("git rev-parse HEAD").trim();

    recordMerge({ preSha, postSha, baseBranch: "main", repoRoot: repo, files: 1, ts: sample.ts });

    // First boot: records the attempt, no revert.
    expect(await revertPendingMergeIfCrashed()).toBeNull();
    expect(readLastMerge()!.bootAttempts).toBe(1);

    // Operator now has an UNCOMMITTED edit to a tracked file — a `git reset --hard`
    // would obliterate it. Simulate a false-positive crash guard (e.g. a boot that
    // failed to bind because of a port conflict, not the merge).
    writeFileSync(keep, "operator's unsaved work\n");

    const result = await revertPendingMergeIfCrashed();
    expect(result).not.toBeNull();
    expect(result!.reverted).toBe(false);
    expect(result!.detail).toMatch(/dirty/i);

    // Data-loss invariant: the uncommitted edit survives, the merge is NOT reverted,
    // and the record stays pending for a later clean boot / manual revert.
    expect(readFileSync(keep, "utf-8")).toBe("operator's unsaved work\n");
    expect(g("git rev-parse HEAD").trim()).toBe(postSha);
    expect(readLastMerge()!.bootPending).toBe(true);

    rmSync(repo, { recursive: true, force: true });
  });

  /** A real repo on `main` with one commit per label; returns each commit's sha. */
  function repoWithCommits(...labels: string[]): { repo: string; shas: string[]; head: () => string } {
    const repo = mkdtempSync(join(tmpdir(), "self-edit-rollback-repo-"));
    const g = (cmd: string) => execSync(cmd, { cwd: repo, encoding: "utf-8" }).trim();
    g("git init -b main");
    g("git config user.email t@t.t");
    g("git config user.name t");
    const shas = labels.map((label) => {
      writeFileSync(join(repo, "file.txt"), `${label}\n`);
      g("git add -A");
      g(`git commit -m ${label}`);
      return g("git rev-parse HEAD");
    });
    return { repo, shas, head: () => g("git rev-parse HEAD") };
  }

  // 2026-11-30: an update landed b6a547b4 but never confirmed, a `git pull`
  // then moved main on, and the next boot reset main to the pre-update commit —
  // discarding the update AND the pull.
  it("crashed-merge guard leaves a branch that moved past the merge alone", async () => {
    const { prepareUpdateMerge, readLastMerge, revertPendingMergeIfCrashed } =
      await import("../src/self-edit/rollback.js");
    const { repo, shas: [pre, post, pulled], head } = repoWithCommits("base", "update", "pulled");
    prepareUpdateMerge({ preSha: pre, postSha: post, baseBranch: "main", repoRoot: repo, files: 0, ts: sample.ts });

    const result = await revertPendingMergeIfCrashed();

    expect(result).toMatchObject({ reverted: false });
    expect(result!.detail).toMatch(/not the merge/);
    expect(head()).toBe(pulled);
    expect(readLastMerge()).toBeNull();
    rmSync(repo, { recursive: true, force: true });
  });

  it("crashed-merge guard hands back the prior record when it clears a moved landing", async () => {
    const { prepareUpdateMerge, readLastMerge, recordMerge, revertPendingMergeIfCrashed } =
      await import("../src/self-edit/rollback.js");
    const { repo, shas: [pre, post] } = repoWithCommits("base", "update", "pulled");
    recordMerge(sample);
    prepareUpdateMerge({ preSha: pre, postSha: post, baseBranch: "main", repoRoot: repo, files: 0, ts: sample.ts });

    await revertPendingMergeIfCrashed();

    expect(readLastMerge()).toMatchObject({ preSha: sample.preSha, postSha: sample.postSha });
    rmSync(repo, { recursive: true, force: true });
  });

  it("crashed-merge guard still reverts a merge the branch is on", async () => {
    const { prepareUpdateMerge, readLastMerge, revertPendingMergeIfCrashed } =
      await import("../src/self-edit/rollback.js");
    const { repo, shas: [pre, post], head } = repoWithCommits("base", "update");
    prepareUpdateMerge({ preSha: pre, postSha: post, baseBranch: "main", repoRoot: repo, files: 0, ts: sample.ts });

    const result = await revertPendingMergeIfCrashed();

    expect(result).toMatchObject({ reverted: true });
    expect(head()).toBe(pre);
    expect(readLastMerge()).toBeNull();
    rmSync(repo, { recursive: true, force: true });
  }, 6 * 60_000);

  it("crashed-merge guard is a no-op once boot is confirmed", async () => {
    const { recordMerge, confirmMergeBoot, revertPendingMergeIfCrashed } =
      await import("../src/self-edit/rollback.js");
    recordMerge(sample);
    confirmMergeBoot();
    expect(await revertPendingMergeIfCrashed()).toBeNull();
  });

  // Undo was a hard reset to the pre-merge commit, which threw away every
  // commit after it (worker parity, gap 21). It is now a new commit.
  it("revertLastMerge undoes the merge by a new commit and keeps the work committed after it", async () => {
    const repo = mkdtempSync(join(tmpdir(), "self-edit-undo-"));
    const g = (cmd: string) => execSync(`git -c user.name=t -c user.email=t@t ${cmd}`, { cwd: repo, encoding: "utf-8" }).trim();
    try {
      g("init -q -b main");
      writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
      g("add -A"); g("commit -qm base");
      const before = g("rev-parse HEAD");
      writeFileSync(join(repo, "a.ts"), "export const a = 2;\n");
      g("commit -qam selfedit");
      const after = g("rev-parse HEAD");
      writeFileSync(join(repo, "later.ts"), "export const later = true;\n");
      g("add -A"); g("commit -qm later");
      const { recordWorkerMerge } = await import("../src/agency/merge-ledger.js");
      const { recordMerge, revertLastMerge } = await import("../src/self-edit/rollback.js");
      const ledgerId = recordWorkerMerge("selfedit-x", { repoRoot: repo, baseBranch: "main", branch: "selfedit/x", before, after }, "self_edit: x").agentId;
      recordMerge({ ...sample, repoRoot: repo, preSha: before, postSha: after, ledgerId });
      const undone = revertLastMerge();
      expect(undone.ok, undone.detail).toBe(true);
      expect(readFileSync(join(repo, "a.ts"), "utf-8").replace(/\r\n/g, "\n")).toBe("export const a = 1;\n");
      expect(readFileSync(join(repo, "later.ts"), "utf-8")).toContain("later");
      expect(g("rev-list --count HEAD")).toBe("4");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
