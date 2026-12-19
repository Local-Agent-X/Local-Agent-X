/**
 * One build per git repository, not only per folder. Two projects in one
 * repository commit on its one checked-out branch through its one index and
 * name their chunk branches autobuild/c<N> in it: a second build there landed
 * on the first one's work and read the first one's chunk 1 as its own. And one
 * folder spelled two ways (case, slashes) got past a guard that compared paths
 * as strings.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parsePlanText } from "../src/auto-build/plan-parser.js";

const mocks = vi.hoisted(() => ({ runBuildLoop: vi.fn() }));

vi.mock("../src/auto-build/orchestrator/state.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/auto-build/orchestrator/state.js")>(),
  write: () => true,
  clear: () => true,
}));
vi.mock("../src/auto-build/orchestrator/registry.js", () => ({ register: () => true, unregister: () => true }));
vi.mock("../src/auto-build/loop.js", () => ({ runBuildLoop: mocks.runBuildLoop }));
vi.mock("../src/ops/session-bridge.js", () => ({ broadcastToSession: vi.fn() }));
vi.mock("../src/auto-build/workflow-state.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/auto-build/workflow-state.js")>(),
  updateAppBuildWorkflow: vi.fn(),
}));

const { startOrchestration, isActiveForProject } = await import("../src/auto-build/orchestrator/manager.js");
const { buildScopeOf } = await import("../src/auto-build/orchestrator/build-scope.js");

const PLAN = parsePlanText("# Plan\n\n## Phase A\n\n### Chunk 1 — Init\n\n- **Class:** trunk\n- **Slice:** initialize.\n- **Done when:** boots.");
const start = (projectDir: string) => startOrchestration({
  sessionId: "one-build-per-repo", projectDir, planPath: resolve(projectDir, "spec", "plan.md"), plan: PLAN, startingChunk: 1,
});

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "lax-one-build-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  return dir;
}

beforeEach(() => {
  // A loop that never ends: the build stays live for the next start to meet.
  mocks.runBuildLoop.mockReturnValue(new Promise(() => {}));
});

describe("one build per git repository", () => {
  it("refuses a second build in another folder of the same repository, and says why", () => {
    const root = repo();
    const a = join(root, "app-a");
    const b = join(root, "app-b");
    mkdirSync(a);
    mkdirSync(b);
    start(a);
    expect(() => start(b)).toThrow(/same git repository/);
    // b's own build is not running: the resume tool must not say it is.
    expect(isActiveForProject(b)).toBe(false);
    expect(isActiveForProject(a)).toBe(true);
  });

  it("refuses the same folder spelled another way", () => {
    const dir = repo();
    start(dir);
    const respelled = process.platform === "win32" ? dir.toUpperCase().replace(/\\/g, "/") + "/" : dir + "/";
    expect(() => start(respelled)).toThrow(/already running/);
    expect(isActiveForProject(respelled)).toBe(true);
  });

  it("lets two projects in two repositories build at once", () => {
    start(repo());
    expect(() => start(repo())).not.toThrow();
  });

  it("keys a folder outside any repository by the folder itself", () => {
    const plain = mkdtempSync(join(tmpdir(), "lax-one-build-plain-"));
    expect(buildScopeOf(join(plain, "."))).toBe(buildScopeOf(plain));
    expect(buildScopeOf(plain)).not.toBe(buildScopeOf(join(plain, "..")));
  });
});
