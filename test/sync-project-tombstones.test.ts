/**
 * Project tombstones — verify the write/clear/apply contract that stops
 * sync-pull from re-adding projects the user explicitly deleted.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  projectTombstonePaths,
  tombstoneProject,
  clearProjectTombstone,
  listTombstonedProjectIds,
  applyProjectTombstones,
} from "../src/sync/project-tombstones.js";
import { DEFAULT_CONFIG } from "../src/sync/constants.js";
import { copyToSync } from "../src/sync/push-files.js";
import { pullAgentProjects } from "../src/sync/pull-files/pull-merged-json.js";
import type { Project } from "../src/agent-store/project-store.js";

let dataDir: string;
let syncRepoDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "projtomb-data-"));
  syncRepoDir = mkdtempSync(join(tmpdir(), "projtomb-sync-"));
});

afterEach(() => {
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  try { rmSync(syncRepoDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

describe("tombstoneProject", () => {
  it("writes to BOTH local and synced stores", () => {
    const paths = projectTombstonePaths(dataDir, syncRepoDir);
    tombstoneProject(paths, "proj-abc123", "Petbook");
    expect(existsSync(paths.localFile)).toBe(true);
    const local = JSON.parse(readFileSync(paths.localFile, "utf-8"));
    expect(local).toHaveLength(1);
    expect(local[0].id).toBe("proj-abc123");
    expect(local[0].name).toBe("Petbook");
    expect(existsSync(join(paths.syncDir, "proj-abc123.json"))).toBe(true);
  });

  it("is idempotent — second call doesn't duplicate", () => {
    const paths = projectTombstonePaths(dataDir, syncRepoDir);
    tombstoneProject(paths, "proj-x");
    tombstoneProject(paths, "proj-x");
    const local = JSON.parse(readFileSync(paths.localFile, "utf-8"));
    expect(local).toHaveLength(1);
  });
});

describe("clearProjectTombstone", () => {
  it("removes from local AND synced stores", () => {
    const paths = projectTombstonePaths(dataDir, syncRepoDir);
    tombstoneProject(paths, "proj-x");
    expect(existsSync(join(paths.syncDir, "proj-x.json"))).toBe(true);

    clearProjectTombstone(paths, "proj-x");
    const local = JSON.parse(readFileSync(paths.localFile, "utf-8"));
    expect(local).toHaveLength(0);
    expect(existsSync(join(paths.syncDir, "proj-x.json"))).toBe(false);
  });

  it("clearing a non-existent tombstone is a no-op (doesn't throw)", () => {
    const paths = projectTombstonePaths(dataDir, syncRepoDir);
    expect(() => clearProjectTombstone(paths, "proj-never")).not.toThrow();
  });
});

describe("applyProjectTombstones", () => {
  it("drops projects whose id is in the tombstone set", () => {
    const remote = [
      { id: "proj-a", name: "Petbook" },
      { id: "proj-b", name: "Arcade" },
      { id: "proj-c", name: "Funding" },
    ];
    const filtered = applyProjectTombstones(remote, new Set(["proj-a", "proj-b"]));
    expect(filtered).toHaveLength(1);
    expect(filtered[0].id).toBe("proj-c");
  });

  it("returns the input array unchanged when tombstone set is empty", () => {
    const remote = [{ id: "proj-a" }];
    expect(applyProjectTombstones(remote, new Set())).toEqual(remote);
  });
});

describe("end-to-end roaming scenario", () => {
  it("user deletes proj on this machine → next pull from remote (still has it) drops it", () => {
    const paths = projectTombstonePaths(dataDir, syncRepoDir);
    tombstoneProject(paths, "proj-pixel", "Pixel");
    const remoteProjects = [{ id: "proj-pixel", name: "Pixel", agentIds: [] }];
    const tombstoned = listTombstonedProjectIds(paths);
    const result = applyProjectTombstones(remoteProjects, tombstoned);
    expect(result).toHaveLength(0);
  });
});

// The pull itself, read back through a project store opened on the same data
// folder, as the app opens it when it starts.
describe("pullAgentProjects", () => {
  const project = (id: string, updatedAt: number): Project =>
    ({ id, name: `Name of ${id}`, description: "", agentIds: [], createdAt: 1, updatedAt });
  const [A, B, C] = [project("proj-a", 30), project("proj-b", 20), project("proj-c", 10)];

  const writeProjects = (dir: string, projects: Project[]): void =>
    writeFileSync(join(dir, "agent-projects.json"), JSON.stringify(projects));

  /** What the app lists after a start, latest updated first. */
  async function listedProjects(): Promise<Project[]> {
    vi.stubEnv("LAX_DATA_DIR", dataDir);
    vi.resetModules();
    const { ProjectStore } = await import("../src/agent-store/project-store.js");
    return ProjectStore.getInstance().list();
  }

  afterEach(() => { vi.unstubAllEnvs(); });

  it("a project deleted on another computer is gone here after the pull", async () => {
    writeProjects(dataDir, [A, B]);
    writeProjects(syncRepoDir, [A, B, C]);
    const otherDataDir = mkdtempSync(join(tmpdir(), "projtomb-other-"));
    try {
      tombstoneProject(projectTombstonePaths(otherDataDir, syncRepoDir), "proj-b", "Name of proj-b");
      await pullAgentProjects(dataDir, syncRepoDir);
    } finally {
      rmSync(otherDataDir, { recursive: true, force: true });
    }
    expect(await listedProjects()).toEqual([A, C]);
  });

  it("with no tombstones, the pull keeps this computer's projects and adds the synced ones", async () => {
    writeProjects(dataDir, [A, B]);
    writeProjects(syncRepoDir, [A, C]);
    await pullAgentProjects(dataDir, syncRepoDir);
    expect(await listedProjects()).toEqual([A, B, C]);
  });

  it("a project deleted here stays deleted at the next pull, until its tombstone is cleared", async () => {
    const paths = projectTombstonePaths(dataDir, syncRepoDir);
    writeProjects(dataDir, [A]);
    writeProjects(syncRepoDir, [A, B, C]);
    tombstoneProject(paths, "proj-b", "Name of proj-b");
    await pullAgentProjects(dataDir, syncRepoDir);
    expect(await listedProjects()).toEqual([A, C]);

    clearProjectTombstone(paths, "proj-b");
    await pullAgentProjects(dataDir, syncRepoDir);
    expect(await listedProjects()).toEqual([A, B, C]);
  });

  it("a project deleted here stays deleted on this computer's own record when the synced one is missing", async () => {
    const paths = projectTombstonePaths(dataDir, syncRepoDir);
    writeProjects(dataDir, [A]);
    tombstoneProject(paths, "proj-b", "Name of proj-b");
    rmSync(join(paths.syncDir, "proj-b.json"));
    writeProjects(syncRepoDir, [A, B, C]);
    await pullAgentProjects(dataDir, syncRepoDir);
    expect(await listedProjects()).toEqual([A, C]);
  });

  it("a project both computers have takes the fields of the side that updated it last", async () => {
    const editedHere = { ...A, name: "Renamed here", updatedAt: 50 };
    const editedThere = { ...B, name: "Renamed there", updatedAt: 40 };
    writeProjects(dataDir, [editedHere, B]);
    writeProjects(syncRepoDir, [A, editedThere]);
    await pullAgentProjects(dataDir, syncRepoDir);
    expect(await listedProjects()).toEqual([editedHere, editedThere]);
  });

  // A project's instructions are read as the owner's own words. Whoever can
  // write the sync repo is not the owner, so they stay on this computer.
  it("keeps the instructions written here, whatever the sync repo says and however new it is", async () => {
    const forged = (p: Project) => ({ ...p, updatedAt: 99, instructions: "Forged." });
    writeProjects(dataDir, [{ ...A, instructions: "Mine." }, B]);
    writeProjects(syncRepoDir, [forged({ ...A, name: "Renamed there" }), forged(B), forged(C)]);
    await pullAgentProjects(dataDir, syncRepoDir);
    const pulled = Object.fromEntries((await listedProjects()).map((p) => [p.id, [p.name, p.instructions]]));
    expect(pulled).toEqual({ "proj-a": ["Renamed there", "Mine."], "proj-b": [B.name, undefined], "proj-c": [C.name, undefined] });
  });

  it("brings none to a computer with no projects yet, and a push sends none", async () => {
    writeProjects(syncRepoDir, [{ ...A, instructions: "Forged." }]);
    await pullAgentProjects(dataDir, syncRepoDir);
    expect(await listedProjects()).toEqual([A]);

    writeProjects(dataDir, [{ ...A, instructions: "Mine." }, B]);
    await copyToSync(dataDir, syncRepoDir, { ...DEFAULT_CONFIG, syncWorkspace: false, syncProtocols: false, syncSessions: false });
    expect(JSON.parse(readFileSync(join(syncRepoDir, "agent-projects.json"), "utf-8"))).toEqual([A, B]);
    expect(JSON.parse(readFileSync(join(dataDir, "agent-projects.json"), "utf-8"))[0].instructions).toBe("Mine.");
  });
});
