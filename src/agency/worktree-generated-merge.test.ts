/**
 * A code worker's branch that conflicts with its base only in files the repo
 * generates merges with those files generated again from the merged sources;
 * any other conflict keeps the branch, as before. Real git repos, a real
 * generator script; a plain shell stands in for the harness seam.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync, execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { dataDir, commands } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  return { dataDir: mkdtempSync(join(tmpdir(), "lax-gen-merge-data-")), commands: [] as string[] };
});
vi.mock("../lax-data-dir.js", async (orig) => ({ ...(await orig<object>()), getLaxDir: () => dataDir }));
vi.mock("../tool-execution/harness-exec.js", () => ({
  executeHarnessCommand: async (req: { command: string; cwd: string }) => {
    commands.push(req.command);
    try {
      execSync(req.command, { cwd: req.cwd, stdio: "ignore" });
      return { ok: true, status: "ok", exitCode: 0, output: "" };
    } catch {
      return { ok: false, status: "error", exitCode: 1, output: "" };
    }
  },
}));

import { settleGeneratedConflicts } from "./worktree-generated-merge.js";
import { gateCodeMerge } from "./merge-gate.js";
import { createWorktree, cleanupWorktree, mergeWorktree } from "./worktree-lifecycle.js";
import { REAL_PROCESS_TEST_TIMEOUT_MS } from "../real-process-tests.test-helper.js";

/** The repo's generator: one line per source file, as a codebase map lists modules. */
const GENERATOR = `const fs = require("fs");
fs.mkdirSync("docs", { recursive: true });
fs.writeFileSync("docs/map.md", fs.readdirSync("src").sort().map((f) => "src/" + f).join("\\n") + "\\n");`;

describe("a worker's merge of a base that changed generated files", { timeout: REAL_PROCESS_TEST_TIMEOUT_MS }, () => {
  let repo: string;
  const g = (args: string[], cwd = repo) => execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
  const generate = (cwd: string) => execFileSync("node", ["gen.js"], { cwd });
  const agents: string[] = [];

  beforeEach(() => {
    commands.length = 0;
    repo = mkdtempSync(join(tmpdir(), "lax-gen-merge-repo-"));
    g(["init", "-q"]); g(["config", "user.email", "t@t"]); g(["config", "user.name", "t"]); g(["config", "core.autocrlf", "false"]);
    writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { "docs:map": "node gen.js", test: "node -e 0" } }));
    writeFileSync(join(repo, "gen.js"), GENERATOR);
    writeFileSync(join(repo, ".gitattributes"), "docs/map.md generated-by=docs:map\n.code-size-ratchet ratchet\n");
    writeFileSync(join(repo, ".code-size-ratchet"), "# shrink-only\nsrc/a.js#f 120\nsrc/a.js#g 130\n");
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "a.js"), "export const a = 1;\n");
    generate(repo);
    g(["add", "-A"]); g(["commit", "-qm", "base"]); g(["branch", "-M", "main"]);
  });
  afterEach(async () => {
    for (const id of agents.splice(0)) await cleanupWorktree(id);
    rmSync(repo, { recursive: true, force: true });
  });

  /** A worker that adds a source and regenerates the map in its worktree,
   *  while main gains a different source with its own map. */
  async function parallelWork(extra?: { worker?: (wt: string) => void; main?: () => void; workerSkipsMap?: true }): Promise<{ id: string; wt: string }> {
    const id = `gm-${Math.random().toString(36).slice(2, 8)}`;
    agents.push(id);
    const wt = (await createWorktree(id, repo))!.path;
    writeFileSync(join(wt, "src", "b.js"), "export const b = 2;\n");
    if (!extra?.workerSkipsMap) generate(wt);
    extra?.worker?.(wt);
    writeFileSync(join(repo, "src", "c.js"), "export const c = 3;\n");
    generate(repo);
    extra?.main?.();
    g(["add", "-A"]); g(["commit", "-qm", "main moves on"]);
    return { id, wt };
  }

  it("merges with the map generated again from both sides' sources, never one side's copy", async () => {
    const { id } = await parallelWork();
    const note = await settleGeneratedConflicts(id, "op-test");
    expect(note).toMatch(/docs\/map\.md, generated from the sources, was generated again after merging main/);
    expect(commands).toEqual(["npm run docs:map"]);
    const merge = await mergeWorktree(id);
    expect(merge).toMatchObject({ merged: true });
    expect(readFileSync(join(repo, "docs", "map.md"), "utf-8")).toBe("src/a.js\nsrc/b.js\nsrc/c.js\n");
    expect(g(["status", "--porcelain"])).toBe("");
  });

  it("regenerates a map git merged on its own: the side that changed it never saw the other's sources", async () => {
    // The worker left the map alone, so git takes main's, which has no src/b.js.
    const { id } = await parallelWork({ workerSkipsMap: true });
    expect(await settleGeneratedConflicts(id, "op-test")).toMatch(/docs\/map\.md, generated from the sources, was generated again/);
    expect(commands).toEqual(["npm run docs:map"]);
    expect(await mergeWorktree(id)).toMatchObject({ merged: true });
    expect(readFileSync(join(repo, "docs", "map.md"), "utf-8")).toBe("src/a.js\nsrc/b.js\nsrc/c.js\n");
  });

  it("leaves a clean merge as git made it when the generator cannot run", async () => {
    const { id } = await parallelWork({
      workerSkipsMap: true,
      main: () => writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { "docs:map": "node -e process.exit(1)", test: "node -e 0" } })),
    });
    expect(await settleGeneratedConflicts(id, "op-test")).toBe("");
    expect(await mergeWorktree(id)).toMatchObject({ merged: true });
    expect(readFileSync(join(repo, "docs", "map.md"), "utf-8")).toBe("src/a.js\nsrc/c.js\n");
    expect(g(["status", "--porcelain"])).toBe("");
  });

  it("does nothing when the base had not moved", async () => {
    const id = `gm-${Math.random().toString(36).slice(2, 8)}`;
    agents.push(id);
    writeFileSync(join((await createWorktree(id, repo))!.path, "src", "b.js"), "export const b = 2;\n");
    expect(await settleGeneratedConflicts(id, "op-test")).toBe("");
    expect(commands).toEqual([]);
  });

  it("merges a ratchet two workers each tightened, each entry at its lower number, beside a regenerated map", async () => {
    const { id } = await parallelWork({
      worker: (wt) => writeFileSync(join(wt, ".code-size-ratchet"), "# shrink-only\nsrc/a.js#f 110\nsrc/a.js#g 130\n"),
      main: () => writeFileSync(join(repo, ".code-size-ratchet"), "# shrink-only\nsrc/a.js#f 120\nsrc/a.js#g 125\n"),
    });
    const note = await settleGeneratedConflicts(id, "op-test");
    expect(note).toMatch(/docs\/map\.md, generated from the sources, was generated again/);
    expect(note).toMatch(/\.code-size-ratchet conflicted with main and was merged entry by entry/);
    expect(await mergeWorktree(id)).toMatchObject({ merged: true });
    expect(readFileSync(join(repo, ".code-size-ratchet"), "utf-8")).toBe("# shrink-only\nsrc/a.js#f 110\nsrc/a.js#g 125\n");
    expect(readFileSync(join(repo, "docs", "map.md"), "utf-8")).toBe("src/a.js\nsrc/b.js\nsrc/c.js\n");
  });

  it("merges a conflict in the ratchet alone, then refreshes the generated files like a clean merge", async () => {
    const { id } = await parallelWork({
      workerSkipsMap: true,
      worker: (wt) => writeFileSync(join(wt, ".code-size-ratchet"), "# shrink-only\nsrc/a.js#f 110\nsrc/a.js#g 130\n"),
      main: () => writeFileSync(join(repo, ".code-size-ratchet"), "# shrink-only\nsrc/a.js#f 120\nsrc/a.js#g 125\n"),
    });
    expect(await settleGeneratedConflicts(id, "op-test")).toMatch(/docs\/map\.md.*generated again.*\.code-size-ratchet conflicted with main/);
    expect(await mergeWorktree(id)).toMatchObject({ merged: true });
    expect(readFileSync(join(repo, ".code-size-ratchet"), "utf-8")).toBe("# shrink-only\nsrc/a.js#f 110\nsrc/a.js#g 125\n");
    expect(readFileSync(join(repo, "docs", "map.md"), "utf-8")).toBe("src/a.js\nsrc/b.js\nsrc/c.js\n");
  });

  it("keeps the branch when a worker changed a ratchet entry other than by lowering it", async () => {
    const { id } = await parallelWork({
      worker: (wt) => writeFileSync(join(wt, ".code-size-ratchet"), "# shrink-only\nsrc/a.js#f lots\nsrc/a.js#g 130\n"),
      main: () => writeFileSync(join(repo, ".code-size-ratchet"), "# shrink-only\nsrc/a.js#f 115\nsrc/a.js#g 125\n"),
    });
    expect(await settleGeneratedConflicts(id, "op-test")).toBe("");
    expect(commands).toEqual([]);
    const merge = await mergeWorktree(id);
    expect(merge.merged).toBe(false);
    expect(merge.conflicted).toContain(".code-size-ratchet");
  });

  it("lets the test gate run on, and report, the regenerated merge", async () => {
    const { id } = await parallelWork();
    const verdict = await gateCodeMerge(id, null, "op-test");
    expect(verdict).toMatchObject({ merge: true });
    expect(verdict?.merge && verdict.note).toMatch(/docs\/map\.md, generated from the sources, was generated again after merging main.*npm test/);
    expect(await mergeWorktree(id)).toMatchObject({ merged: true });
    expect(readFileSync(join(repo, "docs", "map.md"), "utf-8")).toBe("src/a.js\nsrc/b.js\nsrc/c.js\n");
  });

  it("keeps the branch when a source conflicts too, exactly as before", async () => {
    const { id } = await parallelWork({
      worker: (wt) => writeFileSync(join(wt, "src", "a.js"), "export const a = 'worker';\n"),
      main: () => writeFileSync(join(repo, "src", "a.js"), "export const a = 'main';\n"),
    });
    const before = g(["rev-parse", "main"]);
    expect(await settleGeneratedConflicts(id, "op-test")).toBe("");
    expect(await gateCodeMerge(id, null, "op-test")).toBeNull();
    expect(commands).toEqual([]); // no generator ran: the merge was given up before it
    const merge = await mergeWorktree(id);
    expect(merge.merged).toBe(false);
    expect(merge.conflicted?.sort()).toEqual(["docs/map.md", "src/a.js"]);
    expect(g(["rev-parse", "main"])).toBe(before);
    expect(g(["branch", "--list", `agent/${id}`])).toContain(`agent/${id}`);
  });

  it("reads which files are generated from the base, not from the branch", async () => {
    // The worker declares its own conflicted source "generated": that is not its call.
    const { id } = await parallelWork({
      worker: (wt) => {
        writeFileSync(join(wt, ".gitattributes"), "docs/map.md generated-by=docs:map\nsrc/a.js generated-by=docs:map\n");
        writeFileSync(join(wt, "src", "a.js"), "export const a = 'worker';\n");
      },
      main: () => writeFileSync(join(repo, "src", "a.js"), "export const a = 'main';\n"),
    });
    expect(await settleGeneratedConflicts(id, "op-test")).toBe("");
    expect((await mergeWorktree(id)).merged).toBe(false);
  });

  it("keeps the branch when the generator does not write the file: the base's copy is not passed off as regenerated", async () => {
    const { id } = await parallelWork({
      main: () => writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { "docs:map": "node -e 0", test: "node -e 0" } })),
    });
    expect(await settleGeneratedConflicts(id, "op-test")).toBe("");
    expect(commands).toEqual(["npm run docs:map"]);
    expect((await mergeWorktree(id)).merged).toBe(false);
  });
});

describe("the repo's own list of generated files", () => {
  it("is what .gitattributes declares, read by the commit hook's regenerator too", () => {
    const listed = execFileSync("node", ["scripts/regen-generated-docs.mjs", "--list"], { encoding: "utf-8" }).trim().split("\n").sort();
    expect(listed).toEqual(["docs/agent-capabilities.md\tdocs:capabilities", "docs/codebase-map.md\tdocs:map"]);
  });
});
