import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { countPipeOpens, type PipeCounter } from "../tool-execution/pipe-counter.test-helper.js";
import { journalElsewhere } from "./sql-journal.js";
import { sqlTools } from "./sql-tools.js";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "lax-sql-journal-")));
const NAME = `lax-sql-journal-${process.pid}`, FAR = `\\\\localhost\\pipe\\${NAME}`;
const DB = join(root, "a.db"), OTHER = join(root, "b.db"), SHARED = join(root, "shared");
const LEADS_AWAY = `was not opened: the journal beside it leads to ${FAR}, on another computer. Remove or restore the journal with the program that made it, or use a copy of the database without its journal.`;
let pipe: PipeCounter | undefined;
beforeAll(async () => {
  for (const file of [DB, OTHER]) { const db = new Database(file); db.exec("CREATE TABLE t (a)"); db.close(); }
  if (process.platform === "win32") pipe = await countPipeOpens(NAME);
});
afterEach(() => { for (const file of [`${DB}-journal`, `${OTHER}-journal`, SHARED]) rmSync(file, { force: true }); });
afterAll(async () => { await pipe?.stop(); rmSync(root, { recursive: true, force: true }); });

/** A journal as a transaction over several databases leaves it: header, no pages, the shared journal's name. */
function journal(file: string, names: string): void {
  const name = Buffer.from(names), page = Buffer.alloc(4), tail = Buffer.alloc(8), head = Buffer.alloc(512), magic = Buffer.from("d9d505f920a163d7", "hex");
  magic.copy(head); head.writeUInt32BE(2, 16); head.writeUInt32BE(512, 20); head.writeUInt32BE(4096, 24);
  tail.writeUInt32BE(name.length, 0); tail.writeUInt32BE(name.reduce((sum, byte) => (sum + byte) >>> 0, 0), 4);
  writeFileSync(`${file}-journal`, Buffer.concat([head, page, name, tail, magic]));
}
const query = (args: Record<string, unknown>) => sqlTools.find((t) => t.name === "sql_query")!.execute({ database: DB, readonly: false, ...args });

describe.runIf(process.platform === "win32")("a journal that names a place on another computer", () => {
  const raw = (act: (db: Database.Database) => unknown): void => { const db = new Database(DB); try { act(db); } catch { /* the pipe hangs up */ } finally { db.close(); } };

  it("is followed by the engine itself, on open and on ATTACH", async () => {
    journal(DB, FAR);
    expect(await pipe!.opensDuring(() => raw((db) => db.prepare("SELECT * FROM t").all()))).toBeGreaterThan(0);
    rmSync(`${DB}-journal`, { force: true });
    journal(OTHER, FAR);
    expect(await pipe!.opensDuring(() => raw((db) => { db.exec(`ATTACH '${OTHER}' AS z`); db.prepare("SELECT * FROM z.t").all(); }))).toBeGreaterThan(0);
  });

  it("is not followed by any of the SQL tools", async () => {
    journal(DB, FAR);
    for (const tool of sqlTools) for (const readonly of [true, false]) {
      let said = "";
      expect(await pipe!.opensDuring(async () => { said = String((await tool.execute({ database: DB, query: "SELECT * FROM t", readonly })).content); }), tool.name).toBe(0);
      expect(said).toContain(LEADS_AWAY);
    }
    expect(existsSync(`${DB}-journal`)).toBe(true);
  });

  it("is not followed when the database is named with a dot or a blank Windows drops", async () => {
    journal(DB, FAR);
    for (const end of [".", " ", " ."]) {
      expect(await pipe!.opensDuring(() => { const db = new Database(DB + end); try { db.prepare("SELECT * FROM t").all(); } catch { /* the pipe hangs up */ } finally { db.close(); } }), `the engine, ${end}`).toBeGreaterThan(0);
      journal(DB, FAR);
      let said = "";
      expect(await pipe!.opensDuring(async () => { said = String((await query({ database: DB + end, query: "SELECT 1" })).content); }), end).toBe(0);
      expect(said).toContain(LEADS_AWAY);
      expect(await pipe!.opensDuring(async () => { said = String((await query({ database: OTHER, query: `ATTACH '${DB}${end}' AS z` })).content); }), `attached, ${end}`).toBe(0);
    }
  });

  it("is not followed from an attached file, or through a shared journal here that lists it", async () => {
    journal(OTHER, FAR);
    let said = "";
    expect(await pipe!.opensDuring(async () => { said = String((await query({ query: `ATTACH '${OTHER}' AS z` })).content); })).toBe(0);
    expect(said).toContain(LEADS_AWAY);
    writeFileSync(SHARED, `${DB}-journal\0${FAR}\0`);
    journal(DB, SHARED);
    expect(await pipe!.opensDuring(async () => { said = String((await query({ query: "SELECT 1" })).content); })).toBe(0);
    expect(said).toContain(LEADS_AWAY);
  });
});

describe("a journal that names nothing elsewhere", () => {
  it("changes nothing: none, a cut-off one, one with no name, one whose shared journal is gone", async () => {
    expect(journalElsewhere(DB)).toBeNull();
    writeFileSync(`${DB}-journal`, "short"); expect(journalElsewhere(DB)).toBeNull();
    writeFileSync(`${DB}-journal`, Buffer.alloc(600)); expect(journalElsewhere(DB)).toBeNull();
    journal(DB, SHARED); expect(journalElsewhere(DB)).toBeNull();
    expect(String((await query({ query: "SELECT * FROM t" })).content)).toContain("No rows");
  });

  it("stops the open when it cannot be read", () => {
    journal(DB, root); // a folder where the shared journal should be
    expect(journalElsewhere(DB)).toMatch(/could not be read/);
  });
});
