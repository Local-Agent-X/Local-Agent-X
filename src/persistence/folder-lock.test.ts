import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Refusals and swaps a test plants under the lock: `refuse` throws in place of a
// call, `afterLook` runs once, after a reclaimer's first look at the lock.
const planted = vi.hoisted(() => ({
  refuse: null as ((op: "rm" | "rmdir" | "rename" | "write", path: string) => string | null) | null,
  afterLook: null as (() => void) | null,
}));
vi.mock("node:fs", async (importActual) => {
  const actual = await importActual<typeof import("node:fs")>();
  const refuse = (op: "rm" | "rmdir" | "rename" | "write", path: string): void => {
    const code = planted.refuse?.(op, path);
    if (code) throw Object.assign(new Error(`${code}: refused ${op} ${path}`), { code });
  };
  const looked = <T>(value: T): T => {
    const run = planted.afterLook;
    planted.afterLook = null;
    run?.();
    return value;
  };
  return {
    ...actual,
    rmSync: ((path: string, options?: object) => { refuse("rm", path); actual.rmSync(path, options); }) as typeof actual.rmSync,
    rmdirSync: ((path: string) => { refuse("rmdir", path); actual.rmdirSync(path); }) as typeof actual.rmdirSync,
    renameSync: ((from: string, to: string) => { refuse("rename", to); actual.renameSync(from, to); }) as typeof actual.renameSync,
    writeFileSync: ((path: string, data: string, options?: object) => { refuse("write", path); actual.writeFileSync(path, data, options); }) as typeof actual.writeFileSync,
    lstatSync: ((path: string) => looked(actual.lstatSync(path))) as unknown as typeof actual.lstatSync,
    readdirSync: ((path: string) => looked(actual.readdirSync(path))) as unknown as typeof actual.readdirSync,
  };
});

const { _setFolderLockHookForTests, acquireFolderLock } = await import("./folder-lock.js");

const LIVE = JSON.stringify({ pid: process.pid });
const DEAD = JSON.stringify({ pid: 99_999_999 });
let root: string;
let lock: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "folder-lock-"));
  lock = join(root, "record.lock");
});
afterEach(() => {
  planted.refuse = null;
  planted.afterLook = null;
  _setFolderLockHookForTests(null);
  rmSync(root, { recursive: true, force: true });
});

function plant(token: string, owner: string, ageMs = 0): void {
  mkdirSync(lock);
  writeFileSync(join(lock, token), owner);
  age(ageMs);
}
function age(ms: number): void {
  const at = new Date(Date.now() - ms);
  utimesSync(lock, at, at);
}

describe("folder lock release", () => {
  // One refused removal left a lock naming this live process, so nobody could
  // take it again until a restart.
  it("retries a token or folder delete Windows refuses for a moment, until the lock is gone", () => {
    const refused = { rm: 0, rmdir: 0 };
    planted.refuse = (op, target) => {
      if ((op !== "rm" && op !== "rmdir") || (op === "rm" ? !target.startsWith(join(lock, "/")) : target !== lock) || refused[op] >= 3) return null;
      refused[op]++;
      return op === "rm" ? "EBUSY" : "EPERM";
    };
    acquireFolderLock(lock, 0)!();
    expect(refused).toEqual({ rm: 3, rmdir: 3 });
    expect(readdirSync(root)).toEqual([]);
  });

  it("retries a folder that still lists the token it just deleted", () => {
    let refusals = 2;
    planted.refuse = (op) => (op === "rmdir" && refusals-- > 0 ? "ENOTEMPTY" : null);
    acquireFolderLock(lock, 0)!();
    expect(existsSync(lock)).toBe(false);
  });

  it("removes only its own token when another holder has taken the lock over", () => {
    const release = acquireFolderLock(lock, 0)!;
    rmSync(lock, { recursive: true, force: true });
    plant("replacement", LIVE);
    release();
    expect(readdirSync(lock)).toEqual(["replacement"]);
  });
});

describe("folder lock acquire", () => {
  it("an inner take runs under the outer one, and only the outer release frees it", () => {
    const outer = acquireFolderLock(lock, 0)!;
    acquireFolderLock(lock, 0)!();
    expect(existsSync(lock)).toBe(true);
    outer();
    expect(existsSync(lock)).toBe(false);
  });

  it("a folder Windows never lets into place ends the wait and leaves nothing behind", () => {
    planted.refuse = (op) => (op === "rename" ? "EPERM" : null);
    expect(acquireFolderLock(lock, 50)).toBeNull();
    expect(readdirSync(root)).toEqual([]);
  });

  it("never puts a folder in place without its token when writing the token is refused", () => {
    let refusals = 2;
    planted.refuse = (op) => (op === "write" && refusals-- > 0 ? "EBUSY" : null);
    const release = acquireFolderLock(lock, 1_000)!;
    expect(readdirSync(lock)).toHaveLength(1);
    release();
    expect(readdirSync(root)).toEqual([]);
  });

  it("throws when the folder it belongs in is missing", () => {
    expect(() => acquireFolderLock(join(root, "missing", "record.lock"), 50)).toThrow(/ENOENT/);
  });
});

describe("folder lock reclaim", () => {
  it("takes an empty folder left by a failed release after a short grace, not before", () => {
    mkdirSync(lock);
    expect(acquireFolderLock(lock, 0)).toBeNull();
    age(1_000);
    acquireFolderLock(lock, 0)!();
    expect(existsSync(lock)).toBe(false);
  });

  it("abandons a lock over a minute old even when its pid looks alive, and not a younger one", () => {
    plant("holder", LIVE, 30_000);
    expect(acquireFolderLock(lock, 0)).toBeNull();
    expect(readdirSync(lock)).toEqual(["holder"]);
    age(120_000);
    acquireFolderLock(lock, 0)!();
    expect(existsSync(lock)).toBe(false);
  });

  it("does not judge a live lock by the age of the abandoned one it replaced", () => {
    plant("old", LIVE, 120_000);
    planted.afterLook = () => {
      rmSync(lock, { recursive: true, force: true });
      plant("live", LIVE);
    };
    expect(acquireFolderLock(lock, 0)).toBeNull();
    expect(readdirSync(lock)).toEqual(["live"]);
  });

  it("never removes a lock taken after it judged the stale one", () => {
    plant("dead", DEAD, 10_000);
    _setFolderLockHookForTests((point) => {
      if (point !== "after_reclaim_observe") return;
      rmSync(lock, { recursive: true, force: true });
      plant("replacement", LIVE);
    });
    expect(acquireFolderLock(lock, 50)).toBeNull();
    expect(readdirSync(lock)).toEqual(["replacement"]);
  });

  it("leaves a link at the lock's path alone, and everything behind it", () => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "keep.txt"), "keep");
    const old = new Date(Date.now() - 120_000);
    utimesSync(elsewhere, old, old);
    symlinkSync(elsewhere, lock, "junction");
    expect(acquireFolderLock(lock, 0)).toBeNull();
    expect(readdirSync(elsewhere)).toEqual(["keep.txt"]);
    expect(existsSync(lock)).toBe(true);
  });
});
