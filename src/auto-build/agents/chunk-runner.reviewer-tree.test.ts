// A reviewer role run through runChunkAgent leaves the project as it found it.
// Its own file because chunk-runner.test.ts replaces reviewer-leaves-tree.js
// for every case in it: here the real helper runs over a real git project, and
// only the agent run itself is stood in for.

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Keep the definition build hermetic (no bundled SKILL.md read).
vi.mock("../skill-bodies.js", () => ({ loadSkillBody: () => "SKILL BODY" }));

// The agent run: does its edits while it runs, then ends with a result.
const agent = vi.hoisted(() => ({ work: (): void => {} }));
const RUN_ID = "run-reviewer-tree";
vi.mock("../../agents/invoke.js", async () => {
  const { EventBus } = await import("../../event-bus.js");
  return {
    invokeDefinition: () => {
      agent.work();
      // After the caller has subscribed, which it does before it next yields.
      queueMicrotask(() => { void EventBus.emit("handler:agent-result", { agentId: RUN_ID, success: true, result: "what the run said" }); });
      return { runId: RUN_ID, definition: {} };
    },
    takeRunTranscript: () => undefined,
  };
});

import { runChunkAgent, SKEPTIC_PROBE_DIR, _clearChunkAgentDefCache } from "./chunk-runner.js";

const COMMITTED = "export const a = 1;\n";
const EDITED = "export const a = 'changed during the run';\n";

const roots: string[] = [];
afterAll(async () => { await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }))); });
beforeEach(() => { _clearChunkAgentDefCache(); });

/** A throwaway git project with one committed file. */
function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "lax-reviewer-run-"));
  roots.push(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe", encoding: "utf-8" });
  git("init", "-q");
  // Nothing below may reach a repository other than this one.
  expect(realpathSync.native(git("rev-parse", "--absolute-git-dir").trim())).toBe(realpathSync.native(join(dir, ".git")));
  writeFileSync(join(dir, "app.js"), COMMITTED);
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
  return dir;
}

/** Run `role` over a fresh project; the run edits the committed file, adds one
 *  to the project, and writes a probe. */
async function runOver(role: Parameters<typeof runChunkAgent>[0]["role"]) {
  const dir = project();
  agent.work = () => {
    writeFileSync(join(dir, "app.js"), EDITED);
    writeFileSync(join(dir, "added.js"), "added during the run\n");
    mkdirSync(join(dir, SKEPTIC_PROBE_DIR));
    writeFileSync(join(dir, SKEPTIC_PROBE_DIR, "probe.test.js"), "probe\n");
  };
  const result = await runChunkAgent({ role, task: "go", projectDir: dir, silenceLimitMs: 60_000 });
  return { dir, result };
}

describe("what a run changed in the project, once runChunkAgent returns", () => {
  it.each(["chunk-skeptic", "finish-breaker"] as const)("%s: the project is put back, its probe is left, and its result is returned", async (role) => {
    const { dir, result } = await runOver(role);
    expect(readFileSync(join(dir, "app.js"), "utf-8")).toBe(COMMITTED);
    expect(existsSync(join(dir, "added.js"))).toBe(false);
    expect(readFileSync(join(dir, SKEPTIC_PROBE_DIR, "probe.test.js"), "utf-8")).toBe("probe\n");
    expect(result).toMatchObject({ exitCode: 0, stdout: "what the run said" });
  });

  it("a builder's same edits stay: changing the project is its job", async () => {
    const { dir, result } = await runOver("chunk-runner-trunk");
    expect(readFileSync(join(dir, "app.js"), "utf-8")).toBe(EDITED);
    expect(readFileSync(join(dir, "added.js"), "utf-8")).toBe("added during the run\n");
    expect(result).toMatchObject({ exitCode: 0, stdout: "what the run said" });
  });
});
