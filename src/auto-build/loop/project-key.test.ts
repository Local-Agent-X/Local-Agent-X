import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { projectKey } from "./project-key.js";
import { chunkWorktreeName } from "./parallel-waves.js";

describe("projectKey", () => {
  const dir = join(tmpdir(), "Some Project");

  it("is the same however the folder is spelled", () => {
    expect(projectKey(dir.replace(/\\/g, "/"))).toBe(projectKey(dir));
    expect(projectKey(dir.toUpperCase())).toBe(projectKey(dir));
    expect(projectKey(join(dir, "sub", ".."))).toBe(projectKey(dir));
  });

  it("differs between two projects", () => {
    expect(projectKey(join(tmpdir(), "a"))).not.toBe(projectKey(join(tmpdir(), "b")));
  });
});

// The worktree table and folder are the server's, shared by every build: two
// projects building chunk 1 at once took each other's autobuild-c1.
describe("chunkWorktreeName", () => {
  it("gives the same chunk of two projects two names", () => {
    const a = chunkWorktreeName(join(tmpdir(), "app-a"), 1);
    const b = chunkWorktreeName(join(tmpdir(), "app-b"), 1);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^autobuild-c1-[0-9a-f]{16}$/);
  });

  it("gives one project's chunk the same name on every run, so a resume finds its worktree", () => {
    const dir = join(tmpdir(), "app-a");
    expect(chunkWorktreeName(dir, 3)).toBe(chunkWorktreeName(dir, 3));
    expect(chunkWorktreeName(dir, 3)).not.toBe(chunkWorktreeName(dir, 4));
  });
});
