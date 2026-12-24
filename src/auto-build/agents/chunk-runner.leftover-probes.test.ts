// A review cut short leaves its probe folder in the project, untracked. A
// builder started there must not find it: its lint ran over the leftover and it
// changed the project's lint scope to get past it (2026-11-28). The real helper
// runs over a real git project here; only the agent run itself is stood in for,
// and it records what the project holds at the moment it starts.

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

// Keep the definition build hermetic (no bundled SKILL.md read).
vi.mock("../skill-bodies.js", () => ({ loadSkillBody: () => "SKILL BODY" }));

const agent = vi.hoisted(() => ({ onStart: (): void => {} }));
const RUN_ID = "run-leftover-probes";
vi.mock("../../agents/invoke.js", async () => {
  const { EventBus } = await import("../../event-bus.js");
  return {
    invokeDefinition: () => {
      agent.onStart();
      // After the caller has subscribed, which it does before it next yields.
      queueMicrotask(() => { void EventBus.emit("handler:agent-result", { agentId: RUN_ID, success: true, result: "done" }); });
      return { runId: RUN_ID, definition: {} };
    },
    takeRunTranscript: () => undefined,
  };
});

import { runChunkAgent, _clearChunkAgentDefCache, type ChunkAgentRole } from "./chunk-runner.js";

type Files = Record<string, string>;

/** The project's own: two committed files, one of them since edited, and one not yet committed. */
const COMMITTED: Files = { "app.js": "export const a = 1;\n", "eslint.config.js": "export default [];\n" };
const UNCOMMITTED: Files = { "app.js": "export const a = 2;\n", "src/new.js": "export const b = 1;\n" };
const OWN: Files = { ...COMMITTED, ...UNCOMMITTED };
const LEFTOVER: Files = { ".skeptic/probe.test.js": "a probe\n", ".skeptic/deep/more.test.js": "another probe\n" };

const roots: string[] = [];
afterAll(async () => { await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }))); });
beforeEach(() => { _clearChunkAgentDefCache(); });

function tempFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), "lax-leftover-run-"));
  roots.push(dir);
  return dir;
}

function put(dir: string, files: Files): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

/** A throwaway git project with `committed` in its history and `untracked` written over it since. */
function project(committed: Files, untracked: Files): string {
  const dir = tempFolder();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe", encoding: "utf-8" });
  git("init", "-q");
  // Nothing below may reach a repository other than this one.
  expect(realpathSync.native(git("rev-parse", "--absolute-git-dir").trim())).toBe(realpathSync.native(join(dir, ".git")));
  put(dir, committed);
  git("add", "-A", "-f");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
  put(dir, untracked);
  return dir;
}

/** Every file in the project outside `.git`, by its path from the root. */
function filesIn(dir: string): Files {
  const found: Files = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    const name = relative(dir, path).replace(/\\/g, "/");
    if (entry.isFile() && name !== ".git" && !name.startsWith(".git/")) found[name] = readFileSync(path, "utf-8");
  }
  return found;
}

/** What `role`'s run finds in the project when it starts. */
async function foundAtStart(role: ChunkAgentRole, dir: string): Promise<{ files: Files; folders: string[] }> {
  const starts: Array<{ files: Files; folders: string[] }> = [];
  agent.onStart = () => { starts.push({ files: filesIn(dir), folders: readdirSync(dir) }); };
  const result = await runChunkAgent({ role, task: "go", projectDir: dir, silenceLimitMs: 60_000 });
  expect(result).toMatchObject({ exitCode: 0, stdout: "done" });
  expect(starts).toHaveLength(1);
  return starts[0]!;
}

describe("a probe folder an unfinished review left, when the next run starts", () => {
  it.each(["chunk-runner-trunk", "chunk-runner-leaf", "scenario-fix"] as const)("%s: it is gone, and the project's own files are as they were", async (role) => {
    const { files, folders } = await foundAtStart(role, project(COMMITTED, { ...UNCOMMITTED, ...LEFTOVER }));
    expect(files).toEqual(OWN);
    expect(folders).not.toContain(".skeptic");
  });

  it.each(["chunk-skeptic", "finish-breaker"] as const)("%s: starting the reviewer's run does not clear it", async (role) => {
    const { files } = await foundAtStart(role, project(COMMITTED, { ...UNCOMMITTED, ...LEFTOVER }));
    expect(files).toEqual({ ...OWN, ...LEFTOVER });
  });

  it("a folder of that name the project tracks a file in is the project's: a builder finds all of it", async () => {
    const tracked: Files = { ".skeptic/kept.test.js": "the project's own\n" };
    const { files } = await foundAtStart("chunk-runner-trunk", project({ ...COMMITTED, ...tracked }, { ...UNCOMMITTED, ...LEFTOVER }));
    expect(files).toEqual({ ...OWN, ...tracked, ...LEFTOVER });
  });

  it("where git cannot say whose folder it is, a builder finds it still there", async () => {
    const dir = tempFolder();
    // Git stops at this file and fails; it does not look for a repository further up.
    writeFileSync(join(dir, ".git"), "gitdir: ./missing\n");
    put(dir, { ...OWN, ...LEFTOVER });
    const { files } = await foundAtStart("chunk-runner-trunk", dir);
    expect(files).toEqual({ ...OWN, ...LEFTOVER });
  });
});
