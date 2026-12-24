import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { copyFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { MemoryIndex } from "./index.js";
import { authorizeTestFactMutations } from "./test-promotion.test-helper.js";
import { listSnapshots, pruneSnapshots, restoreFacts, snapshotFacts } from "./db-backup.js";

let tempDir: string;
let memory: MemoryIndex;

function open(): MemoryIndex {
  const m = new MemoryIndex(tempDir, { minScore: -1 });
  authorizeTestFactMutations(m);
  return m;
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "lax-backup-"));
  // These tests delete snapshots: only ever under the OS temp folder.
  const fromTemp = relative(tmpdir(), join(tempDir, "memory-backups"));
  expect(fromTemp.startsWith("..") || isAbsolute(fromTemp), `${tempDir} is not under the OS temp folder`).toBe(false);
  mkdirSync(join(tempDir, "memory", "bank", "entities"), { recursive: true });
  mkdirSync(join(tempDir, "memory", "session-summaries"), { recursive: true });
  memory = open();
});

afterEach(() => {
  try { memory.close(); } catch {}
  try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
});

const db = (m: MemoryIndex) => (m as unknown as { db: InstanceType<typeof Database> }).db;
const said = (m: MemoryIndex, content: string) => m.rememberFact(content, { kind: "world", sourceFile: "agent-tool:user-statement" }).fact!.id!;

const fileOf = (day: string) => `memory-facts-${day}.db.gz`;
const noon = (day: string) => new Date(`${day}T12:00:00`);
const backupsDir = () => join(tempDir, "memory-backups");

/** One real snapshot of a made-up fact, under the name of each of these days. */
function snapshotsOn(days: string[]): string {
  const dir = backupsDir();
  said(memory, "@Odalys keeps her sailboat at slip 14");
  const made = snapshotFacts(db(memory), noon(days[0]));
  if (made.status !== "written") throw new Error(`snapshot not written: ${JSON.stringify(made)}`);
  for (const day of days.slice(1)) copyFileSync(made.path, join(dir, fileOf(day)));
  return dir;
}

/** Close the database, delete it and open a new, empty one beside the snapshots. */
function startOver(): void {
  memory.close();
  for (const f of ["memory.db", "memory.db-wal", "memory.db-shm"]) rmSync(join(tempDir, f), { force: true });
  memory = open();
  expect(factsHeld()).toEqual([]);
}

/** That day's snapshot of a database holding exactly these facts. */
function backUp(day: string, facts: string[]): string {
  startOver();
  for (const f of facts) said(memory, f);
  const made = snapshotFacts(db(memory), noon(day));
  expect(made).toMatchObject({ status: "written", facts: facts.length });
  return join(backupsDir(), fileOf(day));
}

const factsHeld = () => (db(memory).prepare("SELECT content FROM facts ORDER BY id").all() as Array<{ content: string }>).map((f) => f.content);
const restore = () => restoreFacts(db(memory), (memory as unknown as { hasFts: boolean }).hasFts);

/** A valid snapshot for that day whose tables hold no rows. */
function emptySnapshot(day: string): void {
  const path = backUp(day, ["Bram grows quinces behind the bakery"]);
  const unzipped = join(tempDir, "emptied.db");
  writeFileSync(unzipped, gunzipSync(readFileSync(path)));
  const snap = new Database(unzipped);
  try {
    snap.pragma("foreign_keys = OFF");
    const tables = snap.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
    for (const { name } of tables) snap.exec(`DELETE FROM ${name}`);
    expect(snap.pragma("quick_check", { simple: true })).toBe("ok");
    expect(snap.prepare("SELECT COUNT(*) FROM facts").pluck().get()).toBe(0);
  } finally {
    snap.close();
  }
  writeFileSync(path, gzipSync(readFileSync(unzipped)));
}

/** Opens and counts its facts, yet quick_check answers with a fault: only that check can tell. */
function isQuietlyDamaged(path: string, facts: number): boolean {
  const snap = new Database(path, { readonly: true, fileMustExist: true });
  try {
    // Every row of the answer: with some pages gone, reading past the first throws.
    const answer = snap.pragma("quick_check") as Array<{ quick_check: string }>;
    return answer[0].quick_check !== "ok"
      && snap.prepare("SELECT COUNT(*) FROM facts").pluck().get() === facts;
  } catch {
    return false; // This page broke the check itself or the count: not a quiet fault.
  } finally {
    snap.close();
  }
}

/** Blank one page of the database, the first whose loss is quiet. */
function blankOnePage(path: string): void {
  const whole = gunzipSync(readFileSync(path));
  const copy = join(tempDir, "damaged.db");
  writeFileSync(copy, whole);
  const intact = new Database(copy, { readonly: true });
  const pageSize = intact.pragma("page_size", { simple: true }) as number;
  const facts = intact.prepare("SELECT COUNT(*) FROM facts").pluck().get() as number;
  intact.close();
  for (let at = pageSize; at < whole.length; at += pageSize) {
    const damaged = Buffer.from(whole);
    damaged.fill(0, at, at + pageSize);
    writeFileSync(copy, damaged);
    if (!isQuietlyDamaged(copy, facts)) continue;
    writeFileSync(path, gzipSync(damaged));
    return;
  }
  throw new Error("no page of this snapshot can be blanked so that its facts still count but quick_check fails");
}

/** Ways a snapshot file goes bad: all but the last still unzip. */
const DAMAGE: Record<string, (path: string) => void> = {
  "cut short inside the zip": (path) => {
    const whole = gunzipSync(readFileSync(path));
    writeFileSync(path, gzipSync(whole.subarray(0, Math.floor(whole.length / 2))));
  },
  "not a database inside the zip": (path) => writeFileSync(path, gzipSync("this is not a sqlite file ".repeat(200))),
  "one page blanked, facts still counted": blankOnePage,
  "not a zip": (path) => writeFileSync(path, "this is not a gzip file"),
};

describe("daily memory snapshots", () => {
  it("writes one checked snapshot a day, holding the facts and their history", () => {
    said(memory, "@Reta vial is 50 mg with 2 mL bac water");
    said(memory, "@Odalys keeps her sailboat at slip 14");

    const first = memory.snapshotFacts();
    expect(first).toMatchObject({ status: "written", facts: 2 });
    expect(memory.snapshotFacts().status).toBe("exists");
    expect(listSnapshots(join(tempDir, "memory-backups"))).toHaveLength(1);
  });

  it("keeps two weeks of days and one per month for a year", () => {
    const dir = join(tempDir, "memory-backups");
    mkdirSync(dir, { recursive: true });
    const start = new Date(2026, 0, 1);
    for (let i = 0; i < 400; i++) {
      const d = new Date(start.getTime() + i * 86_400_000);
      const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      writeFileSync(join(dir, `memory-facts-${day}.db.gz`), "");
    }
    pruneSnapshots(dir);
    const left = listSnapshots(dir).map((s) => s.day);
    expect(left.slice(0, 14)).toHaveLength(14);
    expect(new Set(left.map((d) => d.slice(0, 7))).size).toBe(12);
    expect(left.length).toBeLessThanOrEqual(14 + 12);
    expect(readdirSync(dir).length).toBe(left.length);
  });

  it("lists snapshots newest first", () => {
    const dir = snapshotsOn(["2026-02-28", "2025-12-31", "2026-03-01", "2026-01-15"]);
    expect(listSnapshots(dir).map((s) => s.day)).toEqual(["2026-03-01", "2026-02-28", "2026-01-15", "2025-12-31"]);
  });

  it("deletes the oldest days and leaves the newest fourteen", () => {
    const days = Array.from({ length: 20 }, (_, i) => `2026-03-${String(i + 1).padStart(2, "0")}`);
    const dir = snapshotsOn(days);

    const removed = pruneSnapshots(dir);

    expect(readdirSync(dir).sort()).toEqual(days.slice(6).map(fileOf));
    expect(removed.sort()).toEqual(days.slice(0, 6).map((d) => join(dir, fileOf(d))));

    // Writing the next day's snapshot prunes too: that day stays, the oldest goes.
    expect(snapshotFacts(db(memory), noon("2026-03-21")).status).toBe("written");
    expect(readdirSync(dir).sort()).toEqual([...days.slice(7), "2026-03-21"].map(fileOf));
  });

  it("leaves each older month its newest snapshot, and nothing from before the last twelve months", () => {
    // Fifteen months, 2025-01 to 2026-03, three snapshots in each.
    const months = Array.from({ length: 15 }, (_, i) => `${2025 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`);
    const days = months.flatMap((m) => [`${m}-05`, `${m}-17`, `${m}-28`]);
    const dir = snapshotsOn(days);

    pruneSnapshots(dir);

    // The newest fourteen reach back to 2025-11-17; before that, one a month.
    const monthly = ["2025-04-28", "2025-05-28", "2025-06-28", "2025-07-28", "2025-08-28", "2025-09-28", "2025-10-28"];
    expect(days.slice(-14)[0]).toBe("2025-11-17");
    expect(readdirSync(dir).sort()).toEqual([...monthly, ...days.slice(-14)].map(fileOf));
  });
});

describe("a database that cannot be opened", () => {
  it("is restored from the newest good snapshot instead of starting empty, and says so", () => {
    const id = said(memory, "@Reta vial is 50 mg with 2 mL bac water");
    memory.invalidateFact(id, { by: "agent", reason: "test end" });
    said(memory, "@Odalys keeps her sailboat at slip 14");
    expect(memory.snapshotFacts().status).toBe("written");
    memory.close();

    // Not a database any more.
    for (const f of ["memory.db", "memory.db-wal", "memory.db-shm"]) {
      const p = join(tempDir, f);
      if (existsSync(p)) rmSync(p);
    }
    writeFileSync(join(tempDir, "memory.db"), "this is not a sqlite file ".repeat(200));

    memory = open();
    expect(memory.recovery?.restored).toMatchObject({ facts: 2 });
    expect(existsSync(memory.recovery!.movedTo)).toBe(true);
    expect(memory.recallByEntity("odalys").map((f) => f.content).join()).toContain("slip 14");
    expect(memory.memoryChanges({ factId: id, ops: ["end"] })[0].reason).toBe("test end");
    // Restoring does not log each fact as newly made.
    const creates = db(memory).prepare("SELECT COUNT(*) AS n FROM fact_events WHERE op = 'create'").get() as { n: number };
    expect(creates.n).toBe(2);
    // The change log works on the restored database.
    memory.invalidateFact(id + 1, { by: "agent", reason: "after restore" });
    expect(memory.memoryChanges()[0].reason).toBe("after restore");
  });

  it("never mixes a snapshot into a database that opened fine", () => {
    said(memory, "@Reta vial is 50 mg with 2 mL bac water");
    memory.snapshotFacts();
    memory.close();
    memory = open();
    expect(memory.recovery).toBeNull();
  });
});

describe("choosing the snapshot to restore", () => {
  const older = ["Reta vial is 50 mg with 2 mL bac water", "Odalys keeps her sailboat at slip 14"];
  const newer = ["Bram grows quinces behind the bakery"];

  it("takes the newest of two good ones", () => {
    backUp("2026-03-01", older);
    const newest = backUp("2026-03-02", newer);
    startOver();

    expect(restore()).toEqual({ from: newest, facts: 1 });
    expect(factsHeld()).toEqual(newer);
  });

  it.each(Object.keys(DAMAGE))("passes over a newest one that is damaged (%s)", (kind) => {
    const good = backUp("2026-03-01", older);
    DAMAGE[kind](backUp("2026-03-02", newer));
    startOver();

    expect(restore()).toEqual({ from: good, facts: 2 });
    expect(factsHeld()).toEqual(older);
    expect(existsSync(join(backupsDir(), "restoring.db"))).toBe(false);
  });

  it("passes over a newest one that holds no facts", () => {
    const good = backUp("2026-03-01", older);
    emptySnapshot("2026-03-02");
    startOver();

    expect(restore()).toEqual({ from: good, facts: 2 });
    expect(factsHeld()).toEqual(older);
  });

  it("restores nothing when every snapshot is bad, and leaves no unpacked copy behind", () => {
    emptySnapshot("2026-03-01");
    Object.values(DAMAGE).forEach((damage, i) => damage(backUp(`2026-03-0${i + 2}`, older)));
    const snapshots = readdirSync(backupsDir()).sort();
    expect(snapshots).toHaveLength(1 + Object.keys(DAMAGE).length);
    startOver();

    expect(restore()).toBeNull();
    expect(factsHeld()).toEqual([]);
    expect(readdirSync(backupsDir()).sort()).toEqual(snapshots);
  });

  it("leaves a database that has facts of its own as it is", () => {
    backUp("2026-03-01", older);
    startOver();
    said(memory, newer[0]);

    expect(restore()).toBeNull();
    expect(factsHeld()).toEqual(newer);
  });
});
