/**
 * Pins the union-merge contract used by agent-projects.json pull (and any
 * future record-array pull sharing the same shape).
 *
 * The original pull was destructive last-write-wins on the remote sync-repo
 * file — any locally-newer record was silently overwritten. Repro: a project
 * created on this machine that hadn't been pushed yet got wiped the next
 * time pull ran against a stale sync-repo (2026-05-22 incident).
 *
 * Contract:
 *   - records present only on remote → keep
 *   - records present only on local → keep
 *   - records present on both → keep the one with the higher updatedAt
 *   - missing or non-numeric updatedAt is treated as 0
 */

import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { unionMergeRecordsById, unionMergeBy } from "../src/sync/pull-files.js";
import {
  pullCalendar,
  pullCustomMissions,
  pullIssuesAndTemplates,
  pullTasks,
} from "../src/sync/pull-files/pull-merged-json.js";

interface Rec { id: string; updatedAt?: number; payload?: string }

describe("unionMergeRecordsById", () => {
  it("keeps a local-only record (the bug we just fixed)", () => {
    const local: Rec[] = [
      { id: "proj-A", updatedAt: 100, payload: "alpha" },
      { id: "proj-LOCAL-ONLY", updatedAt: 200, payload: "fresh" },
    ];
    const remote: Rec[] = [
      { id: "proj-A", updatedAt: 100, payload: "alpha" },
    ];
    const merged = unionMergeRecordsById(local, remote);
    expect(merged.find(r => r.id === "proj-LOCAL-ONLY")).toBeDefined();
    expect(merged.find(r => r.id === "proj-LOCAL-ONLY")?.payload).toBe("fresh");
  });

  it("keeps a remote-only record", () => {
    const local: Rec[] = [
      { id: "proj-A", updatedAt: 100 },
    ];
    const remote: Rec[] = [
      { id: "proj-A", updatedAt: 100 },
      { id: "proj-REMOTE-ONLY", updatedAt: 50 },
    ];
    const merged = unionMergeRecordsById(local, remote);
    expect(merged.find(r => r.id === "proj-REMOTE-ONLY")).toBeDefined();
  });

  it("picks the higher updatedAt on id collision", () => {
    const local: Rec[] = [{ id: "proj-A", updatedAt: 200, payload: "local-newer" }];
    const remote: Rec[] = [{ id: "proj-A", updatedAt: 100, payload: "remote-older" }];
    const merged = unionMergeRecordsById(local, remote);
    expect(merged).toHaveLength(1);
    expect(merged[0].payload).toBe("local-newer");
  });

  it("picks remote when remote is newer (the case the old code handled)", () => {
    const local: Rec[] = [{ id: "proj-A", updatedAt: 100, payload: "local-older" }];
    const remote: Rec[] = [{ id: "proj-A", updatedAt: 200, payload: "remote-newer" }];
    const merged = unionMergeRecordsById(local, remote);
    expect(merged[0].payload).toBe("remote-newer");
  });

  it("treats missing updatedAt as 0", () => {
    const local: Rec[] = [{ id: "proj-A", payload: "no-ts" }];
    const remote: Rec[] = [{ id: "proj-A", updatedAt: 1, payload: "with-ts" }];
    const merged = unionMergeRecordsById(local, remote);
    expect(merged[0].payload).toBe("with-ts");
  });

  it("empty inputs return empty", () => {
    expect(unionMergeRecordsById([], [])).toEqual([]);
  });

  it("local-only with empty remote keeps everything", () => {
    const local: Rec[] = [
      { id: "proj-A", updatedAt: 100 },
      { id: "proj-B", updatedAt: 200 },
    ];
    const merged = unionMergeRecordsById(local, []);
    expect(merged).toHaveLength(2);
  });
});

// Generic unionMergeBy covers the snake_case (tasks), name-keyed
// (sidebar pins, custom missions), and no-timestamp (calendar events)
// cases. The wrapper above proves the common id+updatedAt path; these
// pin the variants.
describe("unionMergeBy — generic key + collision predicate", () => {
  interface Task { id: string; updated_at?: number; title?: string }
  interface Named { name: string; payload?: string }

  it("tasks.json shape: snake_case timestamp, local-newer wins", () => {
    const local: Task[] = [
      { id: "t-1", updated_at: 200, title: "local-newer" },
      { id: "t-LOCAL-ONLY", updated_at: 50, title: "fresh" },
    ];
    const remote: Task[] = [
      { id: "t-1", updated_at: 100, title: "remote-older" },
    ];
    const merged = unionMergeBy(local, remote, (x) => x.id, (l, r) => (Number(l.updated_at) || 0) > (Number(r.updated_at) || 0));
    expect(merged.find(t => t.id === "t-1")?.title).toBe("local-newer");
    expect(merged.find(t => t.id === "t-LOCAL-ONLY")).toBeDefined();
  });

  it("name-keyed without timestamp: local-only entry survives stale-remote pull", () => {
    const local: Named[] = [
      { name: "🚀 Rocket Shop", payload: "local-pin" },
    ];
    const remote: Named[] = [
      { name: "Petbook", payload: "from-other-machine" },
    ];
    const merged = unionMergeBy(local, remote, (x) => x.name, () => true);
    expect(merged).toHaveLength(2);
    expect(merged.find(n => n.name === "🚀 Rocket Shop")).toBeDefined();
    expect(merged.find(n => n.name === "Petbook")).toBeDefined();
  });

  it("name-keyed: local-wins-on-collision (local edit beats stale-remote)", () => {
    const local: Named[] = [{ name: "research-flow", payload: "local-edit" }];
    const remote: Named[] = [{ name: "research-flow", payload: "remote-stale" }];
    const merged = unionMergeBy(local, remote, (x) => x.name, () => true);
    expect(merged[0].payload).toBe("local-edit");
  });

  it("skips items with empty/falsy keys", () => {
    const local = [{ id: "" }, { id: "kept" }];
    const remote = [{ id: "from-remote" }];
    const merged = unionMergeBy(local, remote, (x) => x.id, () => true);
    expect(merged.map(m => m.id).sort()).toEqual(["from-remote", "kept"]);
  });
});

// The real pulls over two temp folders, judged by the file the user is left
// with: the merge rule under test is the one each pull passes, not one written
// here.
describe("record-file pulls", () => {
  let dataDir = "";
  let syncDir = "";

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "lax-pull-data-"));
    syncDir = mkdtempSync(join(tmpdir(), "lax-pull-sync-"));
    // The pulls write under dataDir: never let that be a real data folder.
    for (const dir of [dataDir, syncDir]) {
      const fromTmp = relative(tmpdir(), dir);
      expect(fromTmp).toMatch(/^lax-pull-(data|sync)-/);
      expect(isAbsolute(fromTmp)).toBe(false);
    }
  });

  afterEach(() => {
    for (const dir of [dataDir, syncDir]) if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const put = (dir: string, file: string, value: unknown): void =>
    writeFileSync(join(dir, file), JSON.stringify(value), "utf-8");
  const pulled = (file: string): unknown => JSON.parse(readFileSync(join(dataDir, file), "utf-8"));
  // The merge promises which records survive, not their order.
  const byKey = (records: unknown): unknown[] => {
    const keyOf = (r: { id?: string; name?: string }): string => r.id ?? r.name ?? "";
    return [...(records as object[])].sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
  };

  describe("pullTasks", () => {
    // Numeric stamps, the form the merge compares. The step list stores
    // `updated_at` as an ISO string (src/tools/task-tools.ts), which the merge
    // reads as 0; these cases do not cover that form.
    const LOCAL = { id: "t-1", description: "edited here", status: "completed", output: "done" };
    const SYNCED = { id: "t-1", description: "from the other computer", status: "pending" };

    function pullOne(local: object, synced: object): unknown {
      put(dataDir, "tasks.json", [local]);
      put(syncDir, "tasks.json", [synced]);
      pullTasks(dataDir, syncDir);
      return pulled("tasks.json");
    }

    it("keeps the task edited here when it is newer than the synced copy", () => {
      const local = { ...LOCAL, updated_at: 200 };
      expect(pullOne(local, { ...SYNCED, updated_at: 100 })).toEqual([local]);
    });

    it("takes the synced copy when it is newer", () => {
      const synced = { ...SYNCED, updated_at: 200 };
      expect(pullOne({ ...LOCAL, updated_at: 100 }, synced)).toEqual([synced]);
    });

    it("takes the synced copy when both have the same timestamp", () => {
      const synced = { ...SYNCED, updated_at: 100 };
      expect(pullOne({ ...LOCAL, updated_at: 100 }, synced)).toEqual([synced]);
    });

    it("counts a task with no updated_at as older than one that has it, on either side", () => {
      const local = { ...LOCAL, updated_at: 1 };
      expect(pullOne(local, SYNCED)).toEqual([local]);
      const synced = { ...SYNCED, updated_at: 1 };
      expect(pullOne(LOCAL, synced)).toEqual([synced]);
    });

    it("keeps a task only this computer has and adds one only the synced copy has", () => {
      const here = { id: "t-here", description: "only here", updated_at: 50 };
      const there = { id: "t-there", description: "only there", updated_at: 10 };
      const merged = pullOne(here, there);
      expect(merged).toHaveLength(2);
      expect(merged).toEqual(expect.arrayContaining([here, there]));
    });

    // Spacing no writer here produces, so any rewrite shows.
    const HAND_SPACED = '[ {"id":"t-1",   "description":"mine", "updated_at":5} ]\n';

    it("leaves the local file as it was when there is no synced tasks.json", () => {
      writeFileSync(join(dataDir, "tasks.json"), HAND_SPACED, "utf-8");
      pullTasks(dataDir, syncDir);
      expect(readFileSync(join(dataDir, "tasks.json"), "utf-8")).toBe(HAND_SPACED);
      expect(existsSync(join(syncDir, "tasks.json"))).toBe(false);
    });

    it.each([
      ["not JSON", "<<<<<<< HEAD\n[]"],
      ["not a list", '{"id":"t-1","updated_at":999}'],
    ])("leaves the local file as it was when the synced one is %s", (_what, synced) => {
      writeFileSync(join(dataDir, "tasks.json"), HAND_SPACED, "utf-8");
      writeFileSync(join(syncDir, "tasks.json"), synced, "utf-8");
      expect(() => pullTasks(dataDir, syncDir)).not.toThrow();
      expect(readFileSync(join(dataDir, "tasks.json"), "utf-8")).toBe(HAND_SPACED);
    });
  });

  it.each(["agent-issues.json", "agent-templates.json"])(
    "pullIssuesAndTemplates: %s keeps newer local and local-only records, takes newer synced and synced-only ones",
    (file) => {
      const keptLocal = { id: "a", updatedAt: 200, title: "edited here" };
      const takenSynced = { id: "b", updatedAt: 200, title: "edited there" };
      const localOnly = { id: "c", updatedAt: 50, title: "only here" };
      const syncedOnly = { id: "d", updatedAt: 50, title: "only there" };
      put(dataDir, file, [keptLocal, { id: "b", updatedAt: 100, title: "stale here" }, localOnly]);
      put(syncDir, file, [{ id: "a", updatedAt: 100, title: "stale there" }, takenSynced, syncedOnly]);
      pullIssuesAndTemplates(dataDir, syncDir);
      expect(byKey(pulled(file))).toEqual([keptLocal, takenSynced, localOnly, syncedOnly]);
    },
  );

  // Calendar events and custom missions carry no timestamp: the local one
  // always wins a collision.
  it("pullCalendar keeps the local version of an event and local-only events, and adds synced-only ones", () => {
    const local = { id: "e-1", title: "moved to 3pm here" };
    const syncedOnly = { id: "e-2", title: "added there" };
    const localOnly = { id: "e-3", title: "added here" };
    put(dataDir, "calendar.json", { events: [local, localOnly] });
    put(syncDir, "calendar.json", { events: [{ id: "e-1", title: "2pm" }, syncedOnly] });
    pullCalendar(dataDir, syncDir);
    const calendar = pulled("calendar.json") as { events: unknown };
    expect({ ...calendar, events: byKey(calendar.events) }).toEqual({ events: [local, syncedOnly, localOnly] });
  });

  it("pullCustomMissions keeps the local version of a mission and local-only missions, and adds synced-only ones", () => {
    const local = { name: "digest", prompt: "edited here" };
    const syncedOnly = { name: "backup", prompt: "added there" };
    const localOnly = { name: "standup", prompt: "added here" };
    put(dataDir, "custom-missions.json", [local, localOnly]);
    put(syncDir, "custom-missions.json", [{ name: "digest", prompt: "stale" }, syncedOnly]);
    pullCustomMissions(dataDir, syncDir);
    expect(byKey(pulled("custom-missions.json"))).toEqual([syncedOnly, local, localOnly]);
  });
});

// mcp.json uses a different shape — {servers: Map<name, config>} rather
// than an array. The pull block uses object spread instead of unionMergeBy,
// but the contract is the same: union of keys, local-wins on collision.
// This pins the spread-merge expectation that the pull-files block relies on.
describe("mcp.json shape — spread-merge of server map", () => {
  it("union of keys, local wins on collision", () => {
    const local = { servers: { fs: { command: "fs-local" }, sql: { command: "sql-only-local" } } };
    const remote = { servers: { fs: { command: "fs-remote-stale" }, gh: { command: "gh-only-remote" } } };
    const merged = { ...remote, ...local, servers: { ...remote.servers, ...local.servers } };
    expect(Object.keys(merged.servers).sort()).toEqual(["fs", "gh", "sql"]);
    expect(merged.servers.fs.command).toBe("fs-local");
    expect(merged.servers.gh.command).toBe("gh-only-remote");
    expect(merged.servers.sql.command).toBe("sql-only-local");
  });
});
