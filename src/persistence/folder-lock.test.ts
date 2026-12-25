import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Refusals and swaps a test plants under the lock: `refuse` throws in place of a
// call, `afterLook` runs once, after a reclaimer's first look at the lock.
const planted = vi.hoisted(() => ({
  refuse: null as ((op: "rm" | "rmdir" | "rename" | "write" | "read", path: string) => string | null) | null,
  afterLook: null as (() => void) | null,
}));
vi.mock("node:fs", async (importActual) => {
  const actual = await importActual<typeof import("node:fs")>();
  const refuse = (op: "rm" | "rmdir" | "rename" | "write" | "read", path: string): void => {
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
    readFileSync: ((path: string, options?: BufferEncoding) => { refuse("read", String(path)); return actual.readFileSync(path, options); }) as typeof actual.readFileSync,
    lstatSync: ((path: string) => looked(actual.lstatSync(path))) as unknown as typeof actual.lstatSync,
    readdirSync: ((path: string) => looked(actual.readdirSync(path))) as unknown as typeof actual.readdirSync,
  };
});

const { _setFolderLockHookForTests, acquireFolderLock } = await import("./folder-lock.js");
const { currentProcessIncarnation } = await import("./process-incarnation.js");

/** A pid that runs, with nothing to tell it from a later process that reused it. */
const LIVE = JSON.stringify({ pid: process.pid });
const verified = (): string => JSON.stringify({ pid: process.pid, incarnation: currentProcessIncarnation() });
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

describe("a release Windows keeps refusing", () => {
  const refuseReleases = (): void => { planted.refuse = (op, target) => (op === "rm" && target.startsWith(join(lock, "/")) ? "EBUSY" : null); };

  it("is finished by this process's next take, though the token names a live process", () => {
    refuseReleases();
    acquireFolderLock(lock, 0)!();
    expect(readdirSync(lock)).toHaveLength(1);
    planted.refuse = null;
    const release = acquireFolderLock(lock, 1_000);
    expect(release).not.toBeNull();
    release!();
    expect(readdirSync(root)).toEqual([]);
  });

  it("is finished in the background when nothing here takes the lock again", async () => {
    refuseReleases();
    acquireFolderLock(lock, 0)!();
    expect(existsSync(lock)).toBe(true);
    planted.refuse = null;
    await vi.waitFor(() => expect(existsSync(lock)).toBe(false), { timeout: 5_000 });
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

  it("never overtakes a holder known to be running, however old its lock is", () => {
    plant("holder", verified(), 24 * 60 * 60_000);
    expect(acquireFolderLock(lock, 0)).toBeNull();
    expect(readdirSync(lock)).toEqual(["holder"]);
  });

  it("takes an old lock at once when its pid now belongs to another process", () => {
    plant("holder", JSON.stringify({ pid: process.pid, incarnation: `${process.pid}:an-earlier-start` }), 3_000);
    acquireFolderLock(lock, 0)!();
    expect(existsSync(lock)).toBe(false);
  });

  // The parent is another running process, so its record is judged from outside.
  it.each([
    ["the owner could not read its own start time", () => JSON.stringify({ pid: process.ppid, incarnation: `${process.ppid}:fallback-1766600000000` }), false],
    ["the owner's record will not open", verified, true],
  ])("when %s, unknown is not dead: held for a minute, then abandoned", (_label, owner, refuseRead) => {
    plant("holder", owner(), 30_000);
    if (refuseRead) planted.refuse = (op, target) => (op === "read" && target.endsWith("holder") ? "EBUSY" : null);
    expect(acquireFolderLock(lock, 0)).toBeNull();
    expect(readdirSync(lock)).toEqual(["holder"]);
    age(61_000);
    acquireFolderLock(lock, 0)!();
    expect(existsSync(lock)).toBe(false);
  });

  it("takes a lock whose record is malformed after two seconds, not before", () => {
    plant("holder", "{");
    expect(acquireFolderLock(lock, 0)).toBeNull();
    age(3_000);
    acquireFolderLock(lock, 0)!();
    expect(existsSync(lock)).toBe(false);
  });

  it("abandons a lock over a minute old when only a pid says its owner runs, and not a younger one", () => {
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

describe("staging folders left by killed waiters", () => {
  const uuid = (digit: string): string => [8, 4, 4, 4, 12].map((length) => digit.repeat(length)).join("-");
  const stage = (digit: string, owner: string | null, ageMs = 0): string => {
    const name = `record.lock.${uuid(digit)}`;
    mkdirSync(join(root, name));
    if (owner !== null) writeFileSync(join(root, name, uuid(digit)), owner);
    const at = new Date(Date.now() - ageMs);
    utimesSync(join(root, name), at, at);
    return name;
  };
  /** A take that has to wait: the lock is held by this running process. */
  const contend = (): void => {
    plant("holder", verified());
    expect(acquireFolderLock(lock, 0)).toBeNull();
    rmSync(lock, { recursive: true });
  };

  it("are removed by the next caller that has to wait; a running waiter's never is", () => {
    stage("1", DEAD);
    stage("2", LIVE, 120_000);
    stage("3", null, 120_000);
    const kept = [stage("4", verified(), 120_000), stage("5", LIVE), stage("6", null)];
    contend();
    expect(readdirSync(root).sort()).toEqual(kept);
  });

  it("are not looked for by a take that did not have to wait", () => {
    const left = stage("1", DEAD);
    acquireFolderLock(lock, 0)!();
    expect(readdirSync(root)).toEqual([left]);
  });

  it("are not links, nor anything else that shares the lock's name", () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "folder-lock-elsewhere-"));
    try {
      writeFileSync(join(elsewhere, "keep"), DEAD);
      symlinkSync(elsewhere, join(root, `record.lock.${uuid("1")}`), "junction");
      mkdirSync(join(root, "record.lock.notes"));
      contend();
      expect(readdirSync(root).sort()).toEqual([`record.lock.${uuid("1")}`, "record.lock.notes"]);
      expect(readdirSync(elsewhere)).toEqual(["keep"]);
    } finally { rmSync(elsewhere, { recursive: true, force: true }); }
  });

  it("a waiter whose own folder was swept builds it again", () => {
    let swept = false;
    _setFolderLockHookForTests((point) => {
      if (point !== "before_publish" || swept) return;
      swept = true;
      rmSync(join(root, readdirSync(root)[0]), { recursive: true });
    });
    const release = acquireFolderLock(lock, 1_000)!;
    expect(readdirSync(lock)).toHaveLength(1);
    release();
    expect(readdirSync(root)).toEqual([]);
  });
});
