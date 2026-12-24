/**
 * Upkeep never deletes a fact. A retention sweep used to run on every index
 * sync and delete every fact saved more than 365 days ago, current or not,
 * and every opinion below 0.1 confidence; a background job purged ended facts
 * after 30 days (memory audit 2026-11-08). Both are gone: a fact leaves the
 * database only at the user's explicit request (memory_forget).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { appendFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, type FSWatcher } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { MemoryIndex } from "../memory/index.js";
import { startWatcher, type WatcherHandle } from "./index-watcher.js";
import { authorizeTestFactMutations } from "./test-promotion.test-helper.js";

type OnChange = (event: string, filename: string | null) => void;
type StandInWatch = (dir: string, options: { recursive?: boolean }, onChange: OnChange) => FSWatcher;

/** The watch a case puts in place of the real one. While it is null, fs.watch
 *  is the real one, so every other case runs on the real file system. */
const standIn = vi.hoisted(() => ({ watch: null as StandInWatch | null }));

vi.mock("node:fs", async (importActual) => {
  const actual = await importActual<typeof import("node:fs")>();
  return {
    ...actual,
    watch: ((...args: unknown[]) =>
      ((standIn.watch ?? actual.watch) as (...a: unknown[]) => FSWatcher)(...args)) as typeof actual.watch,
  };
});

const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

let tempDir: string;
let memory: MemoryIndex;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "lax-keep-"));
  mkdirSync(join(tempDir, "memory", "bank", "entities"), { recursive: true });
  mkdirSync(join(tempDir, "memory", "session-summaries"), { recursive: true });
  memory = new MemoryIndex(tempDir, { minScore: -1 });
  authorizeTestFactMutations(memory);
});

afterEach(() => {
  try { memory.close(); } catch {}
  try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
});

const db = () => (memory as unknown as { db: InstanceType<typeof Database> }).db;
const exists = (id: number) => db().prepare("SELECT 1 FROM facts WHERE id = ?").get(id) !== undefined;

describe("index sync keeps every fact", () => {
  it("keeps a two-year-old fact, an ended fact and a low-confidence opinion", async () => {
    const old = memory.rememberFact("@Initech is based in Texas", { kind: "world", sourceFile: "agent-tool:user-statement" }).fact!.id!;
    db().prepare("UPDATE facts SET timestamp = ? WHERE id = ?").run(Date.now() - 2 * YEAR_MS, old);
    const ended = memory.rememberFact("@Globex is in Ohio", { kind: "world", sourceFile: "agent-tool:user-statement" }).fact!.id!;
    memory.invalidateFact(ended, { by: "agent", reason: "test" });
    db().prepare("UPDATE facts SET valid_to = ? WHERE id = ?").run(Date.now() - YEAR_MS, ended);
    const opinion = memory.rememberFact("@Acme coffee is fine", { kind: "opinion", confidence: 0.05, sourceFile: "agent-tool" }).fact!.id!;

    memory.markDirty();
    await memory.sync();

    expect([old, ended, opinion].map(exists)).toEqual([true, true, true]);
    const deletes = db().prepare("SELECT COUNT(*) AS n FROM fact_events WHERE op = 'delete'").get() as { n: number };
    expect(deletes.n).toBe(0);
  });
});

const DEBOUNCE_MS = 500;

describe("the memory folder watcher, with change events fired by the test", () => {
  let changed: OnChange;
  let closeWatcher: ReturnType<typeof vi.fn<() => void>>;
  let handle: WatcherHandle;
  let setDirty: ReturnType<typeof vi.fn<() => void>>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    closeWatcher = vi.fn<() => void>();
    handle = { watcher: null, debounceTimer: null };
    setDirty = vi.fn<() => void>();
    standIn.watch = (_dir, _options, onChange) => {
      changed = onChange;
      return Object.assign(new EventEmitter(), { close: closeWatcher }) as unknown as FSWatcher;
    };
  });

  afterEach(() => {
    standIn.watch = null;
    vi.useRealTimers();
  });

  it("marks the index out of date once the debounce has passed, and not before", () => {
    startWatcher(tempDir, setDirty, handle);
    changed("change", "USER.md");

    vi.advanceTimersByTime(DEBOUNCE_MS - 1);
    expect(setDirty).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(setDirty).toHaveBeenCalledTimes(1);
    expect(handle.debounceTimer).toBeNull();
  });

  it("marks once for a burst of ten changes, counted from the last one", () => {
    startWatcher(tempDir, setDirty, handle);
    for (let i = 0; i < 10; i++) {
      if (i > 0) vi.advanceTimersByTime(100);
      changed("change", join("bank", "entities", `page-${i}.md`));
    }

    vi.advanceTimersByTime(DEBOUNCE_MS - 1);
    expect(setDirty).not.toHaveBeenCalled();
    vi.advanceTimersByTime(DEBOUNCE_MS * 4);
    expect(setDirty).toHaveBeenCalledTimes(1);
  });

  it("marks again for a change that comes after the debounce has passed", () => {
    startWatcher(tempDir, setDirty, handle);
    changed("change", "USER.md");
    vi.advanceTimersByTime(DEBOUNCE_MS + 1);
    changed("change", "USER.md");
    vi.advanceTimersByTime(DEBOUNCE_MS + 1);

    expect(setDirty).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["inside a .git folder", join(".git", "index")],
    ["inside a nested .git folder", join("bank", ".git", "HEAD")],
    ["inside node_modules", join("bank", "node_modules", "pkg", "README.md")],
    ["a dot-file at the top", ".DS_Store"],
  ])("ignores a change %s", (_where, filename) => {
    startWatcher(tempDir, setDirty, handle);
    changed("change", filename);

    vi.advanceTimersByTime(DEBOUNCE_MS * 2);
    expect(setDirty).not.toHaveBeenCalled();
  });

  it("marks for a change the platform gives no file name for", () => {
    startWatcher(tempDir, setDirty, handle);
    changed("rename", null);

    vi.advanceTimersByTime(DEBOUNCE_MS);
    expect(setDirty).toHaveBeenCalledTimes(1);
  });

  it("does not throw when the folder cannot be watched, and holds no watcher", () => {
    standIn.watch = () => {
      throw Object.assign(new Error("ENOENT: no such file or directory, watch"), { code: "ENOENT" });
    };

    expect(() => startWatcher(join(tempDir, "missing"), setDirty, handle)).not.toThrow();
    expect(handle).toEqual({ watcher: null, debounceTimer: null });
  });

  it("lets a search find what was typed into a memory file by hand", async () => {
    const index = new MemoryIndex(join(tempDir, "watched"), { minScore: -1 });
    try {
      const file = join(index.getMemoryDir(), "USER.md");
      writeFileSync(file, "# Profile\n\nPlays the violin.\n");
      expect(await index.search("violin")).not.toEqual([]);

      appendFileSync(file, "\nKeeps a tortoise.\n");
      expect(await index.search("tortoise")).toEqual([]);
      changed("change", "USER.md");
      vi.advanceTimersByTime(DEBOUNCE_MS);
      expect((await index.search("tortoise")).map((r) => r.path)).toEqual([file]);
    } finally {
      index.close();
    }
  });

  it("stops with the index: closing it closes the watcher and drops a waiting mark", () => {
    const index = new MemoryIndex(join(tempDir, "watched"), { minScore: -1 });
    try {
      const before = vi.getTimerCount();
      changed("change", "USER.md");
      expect(vi.getTimerCount()).toBe(before + 1);

      index.close();
      expect(vi.getTimerCount()).toBe(before);
      expect(closeWatcher).toHaveBeenCalledTimes(1);
    } finally {
      index.close();
    }
  });
});

describe("the memory folder watcher, on the real file system", () => {
  it("marks the index out of date after a file in a subfolder is edited", async () => {
    const memoryDir = join(tempDir, "memory");
    const page = join(memoryDir, "bank", "entities", "acme.md");
    writeFileSync(page, "# Acme\n");
    const handle: WatcherHandle = { watcher: null, debounceTimer: null };
    const setDirty = vi.fn<() => void>();
    try {
      startWatcher(memoryDir, setDirty, handle);
      // Edits until one is noticed, then leaves the file alone: another edit
      // would restart the debounce.
      await vi.waitFor(() => {
        if (!handle.debounceTimer && setDirty.mock.calls.length === 0) appendFileSync(page, "Another line.\n");
        expect(setDirty).toHaveBeenCalled();
      }, { timeout: 12_000, interval: 50 });
    } finally {
      if (handle.debounceTimer) clearTimeout(handle.debounceTimer);
      handle.watcher?.close();
    }
  });
});
