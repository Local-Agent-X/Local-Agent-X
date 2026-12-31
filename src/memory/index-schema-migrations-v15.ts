/**
 * Memory schema steps v15–v25 (split from index-schema-migrations.ts):
 * the retrieval and provenance repairs of October 2026, the change log of
 * November, and the user's quoted words of December. Runs inside migrateSchema's transaction, after the earlier
 * steps.
 */
import type Database from "better-sqlite3";
import { installFactEvents, logPastEnds } from "./fact-events.js";
import { uniqueEvidenceJson } from "./index-reflect.js";

export function migrateRetrievalAndProvenance(db: InstanceType<typeof Database>, fromVersion: number): void {
  if (fromVersion < 15) {
    // v15: session chunks carry per-message provenance (chunking.ts
    // buildSessionChunks — message ids, the exchange's own time). Existing
    // session chunks were dated by the session's start. Blank the stored
    // hash of every session file so the next sync re-indexes each one once
    // through the builder. The old session-live/ copies are left to the
    // sync sweep, which no longer exempts them and removes them with their
    // FTS and vector rows.
    try { db.exec(`UPDATE files SET hash = '' WHERE source = 'session' AND path NOT LIKE 'session-live/%'`); } catch {}
  }

  if (fromVersion < 16) {
    // v16: the keyword indexes stem (index-schema.ts FTS_TOKENIZE). Without
    // it every-word search failed on word endings — "text" never matched
    // "texted" — and a weaker chunk that happened to carry the literal word
    // won instead: an eval run's past-session search returned the agent's own
    // answer and missed the message the user had said it in, and the agent
    // took a true fact back (2026-10-08). A tokenizer is fixed when an FTS
    // table is created, so drop both here; initSchema recreates them and
    // rebuilds their rows from chunks/facts.
    try { db.exec("DROP TABLE IF EXISTS chunks_fts"); } catch {}
    try { db.exec("DROP TABLE IF EXISTS facts_fts"); } catch {}
  }

  if (fromVersion < 18) {
    // v17/v18: re-chunk every session once through the current indexer.
    // v17 — parsing dropped the harness tag (chunking.ts parseJsonlSession),
    // so kept nudges (since 2026-09-15) and carried-recall rows (since
    // 2026-10-13) were indexed as "[user] …". v18 — the idempotent indexer
    // now keeps one row per distinct chunk (index-ingest.ts); duplicates
    // older indexers wrote survived every re-index before it, v17's
    // included (298 groups on one install). Its delete path also removes
    // their FTS and vector rows. A v16 install re-chunks once.
    try { db.exec(`UPDATE files SET hash = '' WHERE source = 'session'`); } catch {}
  }

  if (fromVersion < 19) {
    // v19: the user message a fact was saved while answering (remember /
    // update_fact), so "you told me that" can point at the message itself —
    // search_past_sessions(message_id) reads it. NULL for older rows and for
    // facts no user message produced (extraction, daily logs, dream).
    try { db.exec(`ALTER TABLE facts ADD COLUMN source_message_id TEXT`); } catch {}
  }

  if (fromVersion < 20) {
    // v20: a project document's whole extracted text, so a project small
    // enough to fit the model's window gets its documents in full
    // (project-docs/full-text.ts). The chunks overlap and cannot be joined
    // back. Blank the stamp of every indexed document so the next pass
    // re-extracts each one once and fills the table.
    db.exec(`CREATE TABLE IF NOT EXISTS project_doc_text (path TEXT PRIMARY KEY, file TEXT NOT NULL, text TEXT NOT NULL)`);
    try { db.exec(`UPDATE files SET hash = '' WHERE source = 'project-doc'`); } catch {}
  }

  if (fromVersion < 21) {
    // v21: the memory change log (fact-events.ts): every create, change, end
    // and delete of a fact, with the row before and after, for history and
    // undo. initSchema re-creates its triggers on every open as well, so a
    // facts column a later step adds is captured. Ends made before the log
    // existed are logged too, so they can be undone.
    installFactEvents(db);
    logPastEnds(db);
  }

  if (fromVersion < 22) {
    // v22: each fact's evidence list once per source. Reflection re-added the
    // same sources on every run (index-reflect.ts, fixed with this step), so
    // one fact held 10,646 entries of which 23 were distinct, and the list
    // was 89% of the 40 MB facts sync file. Only repeats go; every distinct
    // source stays, in the order first seen. evidence_for is upkeep to the
    // change log (fact-events.ts), so this writes no events.
    if (db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'facts'`).get()) {
      const rows = db.prepare(`SELECT id, evidence_for FROM facts WHERE evidence_for LIKE '%,%'`).all() as Array<{ id: number; evidence_for: string }>;
      const update = db.prepare(`UPDATE facts SET evidence_for = ? WHERE id = ?`);
      for (const row of rows) {
        const unique = uniqueEvidenceJson(row.evidence_for);
        if (unique !== row.evidence_for) update.run(unique, row.id);
      }
    }
  }

  if (fromVersion < 23) {
    // v23: one cut per kind of file (chunk-documents.ts). The sync pass and the
    // write-through path cut the same file two ways, and a section over 3200
    // characters was stored as ever-longer copies of itself. Blank the stamp of
    // every file of a re-cut kind: the next sync or backfill pass indexes each
    // one once, in the background, and stamps it in the transaction that writes
    // its chunks, so a pass cut short goes on where it stopped. Until then its
    // old chunks stay searchable, and re-cut text keeps its age (chunk-clock.ts).
    // changed_at is when content was last added to a chunk; NULL reads as
    // updated_at.
    try { db.exec(`ALTER TABLE chunks ADD COLUMN changed_at INTEGER`); } catch { /* column may already exist */ }
    try { db.exec(`UPDATE files SET hash = '' WHERE source IN ('entity', 'daily-log', 'session-summary', 'personality', 'mind')`); } catch { /* a database without a files table has nothing to re-cut */ }
  }

  if (fromVersion < 24) {
    // v24: the user's own words a fact rests on (stored-user-quote.ts), kept
    // beside what was saved. NULL for every fact saved before it and for one
    // with no quote found in what the user typed. user_quote_heard is 1 when they
    // were spoken and speech-to-text heard them.
    try { db.exec(`ALTER TABLE facts ADD COLUMN user_quote TEXT`); } catch { /* column may already exist */ }
    try { db.exec(`ALTER TABLE facts ADD COLUMN user_quote_heard INTEGER`); } catch { /* column may already exist */ }
  }

  if (fromVersion < 25) {
    // v25: what a fact protected as the user's was declared as, where that is not
    // theirs (fact-provenance-label.ts FactSource). NULL: its source says it.
    try { db.exec(`ALTER TABLE facts ADD COLUMN label_source TEXT`); } catch { /* column may already exist */ }
  }

  if (fromVersion < 26) {
    // v26: from when a fact is proven to stand among the user's others, where that it is the
    // newest was only judged (owner-judged.ts, index-facts-invalidate.ts orderProvenAt).
    // NULL: since it was said.
    try { db.exec(`ALTER TABLE facts ADD COLUMN order_proven_at INTEGER`); } catch { /* column may already exist */ }
  }

  if (fromVersion < 27) {
    // v27: up to when what the user said was weighed when a fact of theirs was ended
    // (index-facts-invalidate.ts endedAsOf), so that sync does not end what they said since.
    // NULL: not on record. proven_at: when the user last said a fact word for word
    // (RetainedFact.provenAt). NULL: not proven, as of every fact saved before.
    // refused_against: a JSON list of the facts a save of this one could not be proven to
    // stand rather than, while the user is asked (fact-standoffs.ts). NULL: none.
    try { db.exec(`ALTER TABLE facts ADD COLUMN ended_as_of INTEGER`); } catch { /* column may already exist */ }
    try { db.exec(`ALTER TABLE facts ADD COLUMN proven_at INTEGER`); } catch { /* column may already exist */ }
    try { db.exec(`ALTER TABLE facts ADD COLUMN refused_against TEXT`); } catch { /* column may already exist */ }
  }
}
