// What a restart's report says of an update rests on this: the update is in
// when the source in place holds its commit, also under later ones, and git's
// "no" is told apart from git not being able to look.
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sourceIncludes } from "./update-service.js";

let root: string;
let update: string;
let undone: string;
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf-8", windowsHide: true }).trim();
const commit = (message: string): string => { git(join(root, "app"), "commit", "--allow-empty", "-q", "-m", message); return git(join(root, "app"), "rev-parse", "HEAD"); };

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "lax-source-includes-"));
  git(root, "init", "-q", "app");
  commit("base");
  undone = commit("an update that was undone");
  git(join(root, "app"), "reset", "-q", "--hard", "HEAD~1");
  update = commit("the update");
  commit("a later commit");
  git(root, "clone", "-q", "--depth", "1", pathToFileURL(join(root, "app")).href, "shallow");
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

it.each<[string, string, () => string, boolean | null]>([
  ["an update with a later commit on top", "app", () => update.slice(0, 7), true],
  ["an update that was undone", "app", () => undone.slice(0, 7), false],
  ["a commit this checkout does not have", "app", () => "0123456789abcdef0123456789abcdef01234567", null],
  ["a history cut short", "shallow", () => update, null],
  ["no checkout at all", ".", () => update, null],
])("%s", async (_name, folder, sha, holds) => {
  vi.spyOn(process, "cwd").mockReturnValue(join(root, folder));
  expect(await sourceIncludes(sha())).toBe(holds);
});
