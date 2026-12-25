/**
 * Every runner of the app's own git, against a real repository whose config
 * names programs of its own: no hook and no fsmonitor program runs, and a
 * filter, which git must run, finds none of the server's credentials.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { git, gitAsync } from "./agency/worktree-core.js";
import { composeGitArgs, execGit, execGitSync } from "./git-safety.js";

const RUNNERS: [string, (args: string[], cwd: string) => unknown][] = [
  ["git()", git],
  ["gitAsync()", gitAsync],
  ["execGit()", (args, cwd) => execGit(composeGitArgs(args), { cwd })],
  ["execGitSync()", (args, cwd) => execGitSync(composeGitArgs(args), { cwd, encoding: "utf-8" })],
];
const CREDENTIAL = "GIT_CHILD_ENV_TEST_API_KEY";
const HOOKS = ["pre-commit", "post-commit", "post-checkout", "post-index-change", "reference-transaction"];

let root = "";
let repo = "";
let fired = "";
const slashes = (path: string) => path.replace(/\\/g, "/");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lax-git-child-env-"));
  repo = join(root, "repo");
  fired = join(root, "fired");
  const hooks = join(root, "hooks");
  for (const dir of [repo, fired, hooks]) mkdirSync(dir);
  const plain = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe", windowsHide: true });
  plain("init", "-q", "-b", "main");
  plain("config", "user.name", "t");
  plain("config", "user.email", "t@test.invalid");
  plain("commit", "-q", "--allow-empty", "-m", "base");
  for (const hook of HOOKS) writeFileSync(join(hooks, hook), `#!/bin/sh\ntouch '${slashes(join(fired, hook))}'\n`, { mode: 0o755 });
  plain("config", "core.hooksPath", slashes(hooks));
  plain("config", "core.fsmonitor", `touch '${slashes(join(fired, "fsmonitor"))}'; false`);
  const dump = join(root, "dump.cjs");
  writeFileSync(dump, `require("node:fs").writeFileSync(${JSON.stringify(join(root, "env.json"))}, JSON.stringify(process.env)); process.stdin.pipe(process.stdout);\n`);
  plain("config", "filter.dump.clean", `"${slashes(process.execPath)}" "${slashes(dump)}"`);
  writeFileSync(join(repo, ".git", "info", "attributes"), "*.txt filter=dump\n");
  writeFileSync(join(repo, "a.txt"), "a\n");
  vi.stubEnv(CREDENTIAL, "planted");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("the app's own git", () => {
  it.each(RUNNERS)("%s runs no program of the repository's hooks, and its filter sees no credential", async (_name, run) => {
    await run(["add", "a.txt"], repo);
    await run(["status", "--porcelain"], repo);
    await run(["commit", "-q", "-m", "one"], repo);
    await run(["checkout", "-q", "-b", "other"], repo);

    expect(readdirSync(fired)).toEqual([]);
    expect(existsSync(join(root, "env.json")), "the filter ran").toBe(true);
    const env = JSON.parse(readFileSync(join(root, "env.json"), "utf-8")) as Record<string, string>;
    expect(env).not.toHaveProperty(CREDENTIAL);
    expect(env.HOME ?? env.USERPROFILE).toBe(process.env.HOME);
  }, 60_000);
});

describe("git on the self_edit and update paths", () => {
  it("is only ever run through those runners", () => {
    const src = import.meta.dirname;
    const files = [
      ...readdirSync(join(src, "self-edit")).map((f) => join("self-edit", f)),
      ...readdirSync(join(src, "agency")).map((f) => join("agency", f)),
      ...readdirSync(src).filter((f) => /^(?:update|ota|startup)-/.test(f)),
    ].filter((f) => f.endsWith(".ts") && !/\.test(?:-helper)?\.ts$/.test(f));
    expect(files.length).toBeGreaterThan(40);
    const byName = files.filter((f) =>
      /\b(?:execSync|exec|spawn|spawnSync|execFile|execFileSync)\(\s*["'`]git\b/.test(readFileSync(join(src, f), "utf-8")));
    expect(byName).toEqual([]);
  });
});
