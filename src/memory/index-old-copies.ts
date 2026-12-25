/**
 * Clearing out the ever-longer copies an index from before 2026-12 holds of a
 * long section: one row per line, each the whole section up to that line, so a
 * 113 KB log held 58 MB. Replacing such a file in one transaction holds the
 * thread while the keyword index takes every copy apart again, and that grows
 * with the square of the file. So before a write, most copies go in small
 * batches that let other work run in between.
 *
 * Search stays whole throughout: a copy goes only when the longest one, which
 * stays, starts with all of its text. Ages stay too: KEPT_COPIES copies stay as
 * marks of when each stretch of the section was written, and each takes the
 * oldest clock of the copies dropped since the mark before it, so a pass cut
 * short leaves nothing younger than it was. The write that follows replaces
 * what is left.
 */
import type Database from "better-sqlite3";
import { yieldEventLoop } from "../util/time.js";

const KEPT_COPIES = 32;
/** Text taken out of the keyword index in one go: about 10 ms of work. */
const BATCH_CHARS = 2_000_000;

type Db = InstanceType<typeof Database>;
interface Copy { id: number; updated_at: number; changed_at: number }

export async function dropOldCopies(db: Db, hasFts: boolean, hasVec: boolean, path: string): Promise<void> {
  const groups = db.prepare("SELECT start_line AS line FROM chunks WHERE path = ? GROUP BY start_line HAVING COUNT(*) > ?")
    .all(path, KEPT_COPIES) as Array<{ line: number }>;
  for (const { line } of groups) await dropCopiesFrom(db, hasFts, hasVec, path, line);
}

async function dropCopiesFrom(db: Db, hasFts: boolean, hasVec: boolean, path: string, line: number): Promise<void> {
  const copies = db.prepare(`SELECT id, updated_at, COALESCE(changed_at, updated_at) AS changed_at
    FROM chunks WHERE path = ? AND start_line = ? ORDER BY end_line, id`).all(path, line) as Copy[];
  const textOf = db.prepare("SELECT text FROM chunks WHERE id = ?").pluck();
  const longest = textOf.get(copies[copies.length - 1].id) as string;
  const stride = Math.ceil(copies.length / KEPT_COPIES);

  const deletes = [
    ...(hasFts ? [db.prepare("DELETE FROM chunks_fts WHERE rowid = ?")] : []),
    ...(hasVec ? [db.prepare("DELETE FROM chunks_vec WHERE chunk_id = ?")] : []),
    db.prepare("DELETE FROM chunks WHERE id = ?"),
  ];
  const setClock = db.prepare("UPDATE chunks SET updated_at = ?, changed_at = ? WHERE id = ?");
  const drop = db.transaction((mark: Copy, gone: readonly Copy[]) => {
    const age = gone.reduce((a, c) => Math.min(a, c.updated_at), mark.updated_at);
    const changed = gone.reduce((a, c) => Math.min(a, c.changed_at), mark.changed_at);
    if (age < mark.updated_at || changed < mark.changed_at) {
      setClock.run(age, changed, mark.id);
      [mark.updated_at, mark.changed_at] = [age, changed];
    }
    for (const { id } of gone) for (const del of deletes) del.run(id);
  });

  for (let end = copies.length - 1; end > 0; end -= stride) {
    const mark = copies[end];
    let gone: Copy[] = [];
    let chars = 0;
    for (const copy of copies.slice(Math.max(0, end - stride + 1), end).reverse()) {
      const text = textOf.get(copy.id) as string | undefined;
      // Gone meanwhile, or not a copy (parts of one very long line).
      if (text === undefined || !longest.startsWith(text)) continue;
      gone.push(copy);
      chars += text.length;
      if (chars < BATCH_CHARS) continue;
      drop.immediate(mark, gone);
      await yieldEventLoop();
      if (!db.open) return;
      [gone, chars] = [[], 0];
    }
    if (gone.length) drop.immediate(mark, gone);
    await yieldEventLoop();
    if (!db.open) return;
  }
}
