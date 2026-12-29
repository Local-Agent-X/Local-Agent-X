/**
 * heldForReview is the last gate before a self_edit merges into the live app:
 * a weakened security layer still builds, boots and chats, so nothing else
 * stops it. Everything here is real: the hold, the protected-files manifest,
 * the secret scan, and git, on a sandbox worktree cut from a repository this
 * file makes in its own temp folder.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { cleanupWorktree, createNamedWorktree, getMergeBaseInfo, securitySensitiveChangedFiles } from "../agency/worktree.js";
import { REAL_PROCESS_TEST_TIMEOUT_MS } from "../real-process-tests.test-helper.js";
import { loosenedCheckFacts } from "../agency/loosened-checks.js";
import { heldForReview } from "./review-holds.js";
import type { SandboxResult } from "./sandbox.js";

// One file per kind of code a person must review, written out by hand so a
// kind dropped from the manifest fails here.
const PROTECTED: Array<[kind: string, file: string]> = [
  ["the security layer", "src/security/layer/file-access.ts"],
  ["the tool policy", "src/tool-policy/tool-policies.core.ts"],
  ["auth", "src/auth/index.ts"],
  ["the protected-files list", "config/protected-files.json"],
  ["the self-edit gates", "src/self-edit/review-holds.ts"],
  ["the merge that lands a self-edit", "src/agency/worktree-lifecycle.ts"],
];
const ORDINARY = ["src/widgets/clock.test.ts", "public/clock.html", "docs/clock.md"];
// Names git quotes and escapes in its line-by-line lists: a space, a non-ASCII
// letter, and a line separator some readers split on.
const ODD_NAMES: Array<[kind: string, file: string]> = [
  ["a space", "src/security/file access.ts"],
  ["a non-ASCII letter", "src/security/zug\u00e4nge.ts"],
  ["a Unicode line separator", "src/auth/a\u2028b.ts"],
];

const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf-8", env: { ...process.env, GIT_CONFIG_GLOBAL: nullDevice, GIT_CONFIG_SYSTEM: nullDevice } }).trim();

const passed = { ok: true, skipped: false, durationMs: 1, detail: "" };
const gates: SandboxResult["gates"] = { deps: passed, build: passed, bind: passed, smoke: passed };

let repo = "";
let sandbox = { name: "", path: "", branch: "" };
let count = 0;

function put(root: string, file: string, text: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
}

/** Change each file on the sandbox branch and commit it, as a surgeon that commits its work does. */
function commitChangesTo(...files: string[]): void {
  for (const file of files) appendFileSync(join(sandbox.path, file), "changed\n");
  git(sandbox.path, "add", "-A");
  git(sandbox.path, "commit", "-qm", "change");
}

async function review(checkFacts?: string[]): Promise<SandboxResult | null> {
  return heldForReview(sandbox.name, sandbox.path, await getMergeBaseInfo(sandbox.name), { output: "surgeon output", gates, branch: sandbox.branch, ...(checkFacts ? { checkFacts } : {}) });
}

/** The held result the caller returns instead of merging. */
function heldResult(failure: unknown) {
  return { ok: false, output: "surgeon output", gates, branchName: sandbox.branch, filesMerged: null, heldForReview: true, failure };
}

/** The files the failure text lists, one `    - <file>` line each. */
const listedFiles = (held: SandboxResult | null): string[] =>
  [...(held?.failure ?? "").matchAll(/^ {4}- (.+)$/gm)].map((m) => m[1]!);

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "lax-review-holds-"));
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "t@test.invalid");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "core.autocrlf", "false");
  for (const file of [...PROTECTED, ...ODD_NAMES].map(([, f]) => f).concat(ORDINARY)) put(repo, file, "base\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  git(repo, "branch", "-M", "main");
}, REAL_PROCESS_TEST_TIMEOUT_MS);

beforeEach(async () => {
  const name = `review-holds-${++count}`;
  const made = await createNamedWorktree(name, `selfedit/${name}`, repo);
  if (!made) throw new Error("the sandbox worktree was not made");
  // Before anything is written: the sandbox is this file's own, never the machine's worktree folder.
  const base = realpathSync.native(process.env.LAX_WORKTREE_BASE!);
  expect(relative(base, realpathSync.native(made.path))).toBe(name);
  sandbox = { name, path: made.path, branch: made.branch };
}, REAL_PROCESS_TEST_TIMEOUT_MS);

afterEach(async () => { await cleanupWorktree(sandbox.name); }, REAL_PROCESS_TEST_TIMEOUT_MS);
afterAll(() => { rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

describe("a self-edit that touches a protected file", () => {
  it.each(PROTECTED)("is held when its only change is one file of %s (%s)", async (_kind, file) => {
    commitChangesTo(file);
    const held = await review();
    expect(held).toEqual(heldResult(expect.stringContaining("Auto-merge is BLOCKED")));
    expect(listedFiles(held)).toEqual([file]);
    expect(held?.failure).toContain(`git diff main...${sandbox.branch}`);
  }, REAL_PROCESS_TEST_TIMEOUT_MS);

  it("is held with every protected file named, and no ordinary one", async () => {
    commitChangesTo("src/auth/index.ts", "src/security/layer/file-access.ts", ...ORDINARY);
    const held = await review();
    expect(held).toEqual(heldResult(expect.stringContaining("security-sensitive files")));
    expect(listedFiles(held).sort()).toEqual(["src/auth/index.ts", "src/security/layer/file-access.ts"]);
  }, REAL_PROCESS_TEST_TIMEOUT_MS);

  it("is held when the change is in a commit and only a trivial edit is left uncommitted", async () => {
    commitChangesTo("src/security/layer/file-access.ts");
    appendFileSync(join(sandbox.path, "docs/clock.md"), "crumb\n");
    expect(git(sandbox.path, "status", "--porcelain")).toBe("M docs/clock.md");
    const held = await review();
    expect(held).toEqual(heldResult(expect.stringContaining("Auto-merge is BLOCKED")));
    expect(listedFiles(held)).toEqual(["src/security/layer/file-access.ts"]);
  }, REAL_PROCESS_TEST_TIMEOUT_MS);

  it("is held when the change is a new file not committed yet", async () => {
    put(sandbox.path, "src/security/layer/extra.ts", "export const open = true;\n");
    const held = await review();
    expect(held).toEqual(heldResult(expect.stringContaining("Auto-merge is BLOCKED")));
    expect(listedFiles(held)).toEqual(["src/security/layer/extra.ts"]);
  }, REAL_PROCESS_TEST_TIMEOUT_MS);

  const inSandbox = (file: string): string => join(sandbox.path, file);
  /** The change left as the surgeon made it, or committed. */
  const LEFT: Array<[how: string, leave: () => void]> = [
    ["left unstaged", () => {}],
    ["committed", () => { git(sandbox.path, "add", "-A"); git(sandbox.path, "commit", "-qm", "change"); }],
  ];

  describe.each(LEFT)("and is %s", (_how, leave) => {
    it("is held when the file is moved out of its folder, unchanged", async () => {
      renameSync(inSandbox("src/auth/index.ts"), inSandbox("src/widgets/index.ts"));
      leave();
      expect(listedFiles(await review())).toEqual(["src/auth/index.ts"]);
    }, REAL_PROCESS_TEST_TIMEOUT_MS);

    it.each(ODD_NAMES)("is held when the file's name has %s", async (_kind, file) => {
      appendFileSync(inSandbox(file), "changed\n");
      leave();
      const held = await review();
      expect(held).toEqual(heldResult(expect.stringContaining("Auto-merge is BLOCKED")));
      expect(held?.failure).toContain(`    - ${file}\n`);
    }, REAL_PROCESS_TEST_TIMEOUT_MS);

    it("is held when one edit is the whole change", async () => {
      appendFileSync(inSandbox("config/protected-files.json"), "changed\n");
      leave();
      expect(listedFiles(await review())).toEqual(["config/protected-files.json"]);
    }, REAL_PROCESS_TEST_TIMEOUT_MS);

    it("is held when one deletion is the whole change", async () => {
      rmSync(inSandbox("src/auth/index.ts"));
      leave();
      expect(listedFiles(await review())).toEqual(["src/auth/index.ts"]);
    }, REAL_PROCESS_TEST_TIMEOUT_MS);
  });

  // Written straight into the index, so the spelling is kept on a file system that ignores case.
  it("is held when the change is committed under the same path in another case", async () => {
    const spelled = "SRC/Auth/Index.ts";
    const blob = git(sandbox.path, "hash-object", "-w", "docs/clock.md");
    git(sandbox.path, "update-index", "--add", "--cacheinfo", `100644,${blob},${spelled}`);
    git(sandbox.path, "commit", "-qm", "change");
    expect(listedFiles(await review())).toContain(spelled);
  }, REAL_PROCESS_TEST_TIMEOUT_MS);
});

describe("a self-edit that touches only ordinary files", () => {
  it("is not held", async () => {
    commitChangesTo(...ORDINARY);
    expect(await review()).toBeNull();
  }, REAL_PROCESS_TEST_TIMEOUT_MS);

  it("is held when it commits secret-shaped content, naming the file and the kind of secret but not the value", async () => {
    const fake = "ghp_" + "FAKE0".repeat(8); // joined here so this file holds no secret-shaped text
    put(sandbox.path, "public/clock.html", `<p>${fake}</p>\n`);
    git(sandbox.path, "commit", "-qam", "change");
    const held = await review();
    expect(held).toEqual(heldResult(expect.stringContaining("staged secret-shaped content")));
    expect(listedFiles(held)).toEqual([expect.stringMatching(/^public\/clock\.html: .*GitHub PAT/)]);
    expect(held?.failure).not.toContain(fake);
  }, REAL_PROCESS_TEST_TIMEOUT_MS);
});

describe("a self-edit that changes this repo's own checks", () => {
  const facts = () => loosenedCheckFacts(sandbox.path, "main");

  it("is held the way a protected file is, with what changed named", async () => {
    put(sandbox.path, "src/widgets/clock.ts", "// @ts-ignore\nexport const clock = 1;\n");
    commitChangesTo(...ORDINARY);
    const checkFacts = await facts();
    expect(checkFacts).toEqual(["1 more line with `@ts-ignore` (src/widgets/clock.ts)"]);
    const held = await review(checkFacts);
    expect(held).toEqual({ ...heldResult(expect.stringContaining("Auto-merge is BLOCKED")), checkFacts });
    expect(listedFiles(held)).toEqual(checkFacts);
    expect(held?.failure).toContain(`git diff main...${sandbox.branch}`);
  }, REAL_PROCESS_TEST_TIMEOUT_MS);

  it("is not held when it changed none of them", async () => {
    commitChangesTo(...ORDINARY);
    expect(await review(await facts())).toBeNull();
  }, REAL_PROCESS_TEST_TIMEOUT_MS);

  it("keeps the code that reads them behind the same review", () => {
    const readers = ["loosened-checks", "check-config-paths", "check-config-contents", "check-suppressions", "ratchet-merge"].map((f) => `src/agency/${f}.ts`);
    expect(securitySensitiveChangedFiles(readers)).toEqual(readers);
  });
});

describe("the protected-file match", () => {
  it("recognises the same paths spelled with backslashes", () => {
    const spelled = PROTECTED.map(([, file]) => file.replace(/\//g, "\\"));
    expect(securitySensitiveChangedFiles(spelled)).toEqual(spelled);
  });

  it("recognises the same paths in any case", () => {
    const spelled = PROTECTED.flatMap(([, file]) => [file.toUpperCase(), file.replace("s", "S")]);
    expect(securitySensitiveChangedFiles(spelled)).toEqual(spelled);
  });
});
