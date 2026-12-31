import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDatabaseSafe } from "../memory/index-db.js";
import { linkFact } from "../memory/fact-links.js";
import { installFactEvents, isErased, quoteErased, withFactActor } from "../memory/fact-events.js";
import { fromUntrustedSource, isUnbacked, isUserReported } from "../memory/fact-provenance-label.js";
import { gainTheirWords } from "../memory/index-facts.js";
import { mayTakePlaceOf } from "../memory/fact-corrections.js";
import { endedAsOf, lastSaidAt, mayBeTheirs } from "../memory/index-facts-invalidate.js";
import { needsOwnersProof, noteRefused, refusedAgainst } from "../memory/fact-standoffs.js";
import { uniqueEvidenceJson } from "../memory/index-reflect.js";
import { createLogger } from "../logger.js";

// Sync the `facts` table (and derived entity_mentions) across machines via
// a JSONL file in the sync repo. NOT the whole memory.db — that's 1.5 GB
// of chunks + embedding cache + FTS that's either machine-specific or
// derivable. Facts are the durable knowledge layer; the rest rebuilds.
//
// File format: one JSON object per line, ordered by valid_from. Local
// auto-increment IDs are stripped because they don't translate across
// machines — facts are identified by (kind, content, entities).
//
// Conflict model: on import, INSERT OR IGNORE against the UNIQUE
// (kind, content, entities) WHERE valid_to IS NULL index. If two machines
// independently created the "same" fact, the later one is silently skipped
// — no data loss, one canonical version wins by insert order.
//
// Whether a fact stands is taken from the line changed last (last_updated), but for what
// the user said: an end of that counts only where they have not said it again since what
// it was decided on (`ended_as_of`, memory/index-facts-invalidate.ts endedAsOf); one said
// since ends neither. A machine on an older version, or a line it wrote, drops that field,
// and knows nothing of what waits for the user (memory/fact-standoffs.ts): its end of such
// a fact counts only by a reason that names the user's own act or a repeat, and is else
// taken back on both machines; of any other fact it was decided on what its lines say. Two
// limits: a recall also moves last_updated, so a fact recalled here after another
// machine ended it stays current here and comes back there; and the time a fact was
// said is each machine's own clock, so with clocks apart both of two opposites may
// stay, in the wrong order. Neither loses a fact.

const logger = createLogger("sync.facts");
const FACTS_FILENAME = "facts.jsonl";

interface FactRow {
  id: number;
  kind: string;
  content: string;
  entities: string; // JSON-stringified array
  confidence: number;
  evidence_for: string;
  evidence_against: string;
  source_file: string;
  source_line: number;
  timestamp: number;
  last_updated: number;
  valid_from: number | null;
  valid_to: number | null;
  invalidated_by: number | null;
  invalidation_reason: string | null;
  provenance: string | null;
  occurred_at: number | null;
  source_message_id: string | null;
  user_quote?: string | null;
  user_quote_heard?: number | null;
  order_proven_at?: number | null;
  proven_at?: number | null;
  refused_against?: string | null;
  ended_as_of?: number | null;
  label_source?: string | null;
}

interface ExportedFact {
  // Stable identity (kind + content + entities) so cross-machine dedup
  // doesn't depend on auto-increment IDs.
  kind: string;
  content: string;
  entities: string;
  confidence: number;
  evidence_for: string;
  evidence_against: string;
  source_file: string;
  source_line: number;
  timestamp: number;
  last_updated: number;
  valid_from: number | null;
  valid_to: number | null;
  invalidation_reason: string | null;
  // Where the fact came from: whose words, when it happened, the message it
  // was saved from. Without them an imported fact had no origin, so a
  // model's own note read as something the user said (memory audit
  // 2026-11-08, finding 5). Absent in files written before they were added.
  provenance?: string | null;
  occurred_at?: number | null;
  source_message_id?: string | null;
  // The user's words the fact rests on. Absent when it has none and in lines an
  // older version writes, which drops it. Not part of a fact's identity.
  user_quote?: string;
  /** The quote was spoken. Absent when it was typed. */
  user_quote_heard?: true;
  /** What a fact protected as the user's was declared as (fact-provenance-label.ts). */
  label_source?: string;
  /** Of a fact a model alone read as said again: from when its order is proven, and when it
   *  was said (withOwnTime). */
  order_proven_at?: number;
  judged_said_at?: number;
  /** When the user last said it word for word (RetainedFact.provenAt). */
  proven_at?: number;
  /** The facts a save of it was refused against, by identity (memory/fact-standoffs.ts). */
  refused_against_keys?: FactKey[];
  /** Of an ended fact of the user's: endedAsOf. */
  ended_as_of?: number;
  // `invalidated_by` is encoded as the natural identity of the
  // replacement fact, not a local row ID — IDs differ per machine. The
  // import resolves this to a local row ID in a second pass.
  invalidated_by_key: FactKey | null;
}
interface FactKey { kind: string; content: string; entities: string }

/** The entity names in a synced row's `entities` JSON; none when malformed. */
function entityNames(entitiesJson: string): string[] {
  try {
    const parsed: unknown = JSON.parse(entitiesJson);
    return Array.isArray(parsed) ? parsed.filter((e): e is string => typeof e === "string" && e.length > 0) : [];
  } catch {
    return [];
  }
}

/** A fact whose order is only judged is written with the time that is proven
 *  from as its `timestamp`, and when it was said beside that. A machine on an older version
 *  knows neither of the two fields and drops them: it then holds the fact as it stood without
 *  the judgement, so a sweep there never ends what was said since for it, and nothing of the kind
 *  comes back. It may end this fact for the newer one, as it would had nobody judged. */
function withOwnTime(line: ExportedFact): ExportedFact {
  return typeof line.order_proven_at === "number" && typeof line.judged_said_at === "number" ? { ...line, timestamp: line.judged_said_at } : line;
}

function identityKey(f: FactKey): string {
  return `${f.kind}\x00${f.content}\x00${f.entities}`;
}

export function exportFactsForSync(dataDir: string, syncDir: string): { exported: number } {
  const dbPath = join(dataDir, "memory.db");
  if (!existsSync(dbPath)) return { exported: 0 };

  const db = openDatabaseSafe(dbPath);
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("busy_timeout = 5000");

    const facts = db.prepare("SELECT * FROM facts ORDER BY valid_from ASC NULLS FIRST, timestamp ASC").all() as FactRow[];

    // Build id -> identity map so we can encode invalidated_by as a stable key.
    const byId = new Map<number, FactRow>();
    for (const f of facts) byId.set(f.id, f);

    // A current fact is later than every ended one with its identity here, whatever the
    // clocks say: an import merges into the current one. A clock behind the machine that
    // ended it would else say the user's repeat came first, and that machine drop it.
    const endedAt = new Map<string, number>();
    for (const f of facts) if (f.valid_to !== null) endedAt.set(identityKey(f), Math.max(f.last_updated, endedAt.get(identityKey(f)) ?? 0));
    const changedAt = (f: FactRow) => (f.valid_to === null ? Math.max(f.last_updated, (endedAt.get(identityKey(f)) ?? 0) + 1) : f.last_updated);

    const lines: string[] = [];
    for (const f of facts) {
      const keysOf = (ids: number[]) => ids.flatMap((id) => { const target = byId.get(id); return target ? [{ kind: target.kind, content: target.content, entities: target.entities }] : []; });
      const invalidatedByKey = f.invalidated_by === null ? null : keysOf([f.invalidated_by])[0] ?? null;
      const refused = f.refused_against ? keysOf(refusedAgainst(db, f.id)) : [];
      const exported: ExportedFact = {
        kind: f.kind,
        content: f.content,
        entities: f.entities,
        confidence: f.confidence,
        evidence_for: f.evidence_for,
        evidence_against: f.evidence_against,
        source_file: f.source_file,
        source_line: f.source_line,
        timestamp: f.order_proven_at ?? f.timestamp,
        last_updated: changedAt(f),
        valid_from: f.valid_from,
        valid_to: f.valid_to,
        invalidation_reason: f.invalidation_reason,
        provenance: f.provenance,
        occurred_at: f.occurred_at,
        source_message_id: f.source_message_id,
        ...(f.label_source ? { label_source: f.label_source } : {}),
        ...(f.order_proven_at != null ? { order_proven_at: f.order_proven_at, judged_said_at: f.timestamp } : {}),
        ...(f.proven_at != null ? { proven_at: f.proven_at } : {}),
        ...(refused.length > 0 ? { refused_against_keys: refused } : {}),
        ...(f.valid_to !== null && f.ended_as_of != null ? { ended_as_of: f.ended_as_of } : {}),
        ...(f.user_quote ? { user_quote: f.user_quote, ...(f.user_quote_heard === 1 ? { user_quote_heard: true as const } : {}) } : {}),
        invalidated_by_key: invalidatedByKey,
      };
      lines.push(JSON.stringify(exported));
    }

    const outPath = join(syncDir, FACTS_FILENAME);
    writeFileSync(outPath, lines.join("\n") + (lines.length > 0 ? "\n" : ""), "utf-8");
    return { exported: facts.length };
  } finally {
    db.close();
  }
}

interface LocalFact { id: number; timestamp: number; last_updated: number; valid_to: number | null; source_file: string; provenance: string | null; occurred_at: number | null; order_proven_at: number | null; proven_at: number | null; ended_as_of: number | null; invalidation_reason: string | null }

/**
 * This machine's facts by identity (kind, content, entities), read once.
 * Several rows can share one identity (a fact and the copy that replaced it).
 */
function localFactsByIdentity(db: ReturnType<typeof openDatabaseSafe>): Map<string, LocalFact[]> {
  const rows = db.prepare("SELECT * FROM facts ORDER BY id")
    .all() as Array<LocalFact & { kind: string; content: string; entities: string }>;
  const byIdentity = new Map<string, LocalFact[]>();
  for (const row of rows) {
    const key = identityKey(row);
    const { id, timestamp, last_updated, valid_to, source_file, provenance, occurred_at, order_proven_at, proven_at, ended_as_of, invalidation_reason } = row;
    const fact = { id, timestamp, last_updated, valid_to, source_file, provenance, occurred_at, order_proven_at, proven_at, ended_as_of, invalidation_reason };
    const same = byIdentity.get(key);
    if (same) same.push(fact); else byIdentity.set(key, [fact]);
  }
  return byIdentity;
}

/** The row an import merges into: the one still valid, then the most recently
 *  updated. The order the per-fact query used, applied to rows as they stand
 *  now, so an update made earlier in the same import is seen. */
function mergeTarget(rows: LocalFact[] | undefined): LocalFact | undefined {
  let best: LocalFact | undefined;
  for (const row of rows ?? []) {
    if (!best) { best = row; continue; }
    const rowLive = row.valid_to === null;
    const bestLive = best.valid_to === null;
    if (rowLive !== bestLive ? rowLive : row.last_updated > best.last_updated) best = row;
  }
  return best;
}

/** The lines with those of one identity in the order they came to be, the one that says
 *  how the fact stands now last. A fact that was corrected and then said again has an
 *  ended line and a current one, and the file's order (valid_from, which not every save
 *  writes) put either first: read last, the ended one took the fact away here. */
function inOrderOfChange(remote: ExportedFact[]): ExportedFact[] {
  const byIdentity = new Map<string, ExportedFact[]>();
  for (const r of remote) byIdentity.set(identityKey(r), [...(byIdentity.get(identityKey(r)) ?? []), r]);
  const current = (r: ExportedFact) => (r.valid_to == null ? 1 : 0);
  return [...byIdentity.values()].flatMap((lines) => lines.sort((a, b) => a.last_updated - b.last_updated || current(a) - current(b)));
}

/** Whether a synced line is a later statement of the current or ended fact here. */
function saidLater(r: ExportedFact, here: LocalFact): boolean {
  return r.valid_to == null && r.timestamp > here.timestamp
    && mayTakePlaceOf({ sourceFile: r.source_file, provenance: r.provenance }, { sourceFile: here.source_file, provenance: here.provenance });
}

const theirs = (f: { source_file: string; provenance?: string | null }): boolean => mayBeTheirs({ sourceFile: f.source_file, provenance: f.provenance });
const weighedUpTo = (f: { valid_to: number | null; ended_as_of?: number | null; invalidation_reason: string | null; timestamp: number }): number | undefined =>
  (f.valid_to == null ? undefined : endedAsOf({ endedAsOf: f.ended_as_of, reason: f.invalidation_reason, validTo: f.valid_to, timestamp: f.timestamp }));

/** What a synced line's end was made for: the fact here with that identity, and when any
 *  synced line says it was said. */
type ReplacedBy = { id?: number; saidAt: number } | undefined;

/** Whether a synced line ends what the user said and is still current here before they last
 *  said it, or, by a machine that knew nothing of that, a fact that waits for their proof
 *  (memory/fact-standoffs.ts). */
function endsUnproven(db: ReturnType<typeof openDatabaseSafe>, r: ExportedFact, here: LocalFact, by: ReplacedBy): boolean {
  if (here.valid_to !== null || r.valid_to == null || !theirs(here)) return false;
  const weighed = weighedUpTo(r);
  const newer = r.invalidated_by_key && { id: by?.id, content: r.invalidated_by_key.content, entities: entityNames(r.invalidated_by_key.entities) };
  if (weighed === undefined && needsOwnersProof(db, { id: here.id, content: r.content, entities: entityNames(r.entities), provenAt: here.proven_at }, newer ?? undefined)) return true;
  // That machine weighed what it knew: when its own lines say either was said.
  const upTo = weighed ?? Math.max(r.timestamp, r.occurred_at ?? 0, by?.saidAt ?? 0);
  return lastSaidAt(db, { id: here.id, occurredAt: here.occurred_at, timestamp: here.timestamp }) > upTo;
}

/** Whether a synced line says that the user said again what was ended here before that. */
function saidSinceEnded(r: ExportedFact, here: LocalFact): boolean {
  const upTo = weighedUpTo(here);
  return r.valid_to == null && theirs(r) && upTo !== undefined && r.timestamp > upTo;
}

/** The quotes in the synced lines, by fact and source. After a merge of two machines'
 *  files a fact can stand twice, once from an older version that dropped its quote. */
function quotesByFact(remote: ExportedFact[]): (fact: ExportedFact) => { text: string; heard: boolean } | null {
  const keyOf = (f: ExportedFact) => `${identityKey(f)}\x00${f.source_file}`;
  const quotes = new Map<string, { text: string; heard: boolean }>();
  for (const f of remote) if (typeof f.user_quote === "string" && f.user_quote && !quotes.has(keyOf(f))) quotes.set(keyOf(f), { text: f.user_quote, heard: f.user_quote_heard === true });
  return (f) => quotes.get(keyOf(f)) ?? null;
}

const labelSourceOf = (r: ExportedFact): string | null => (typeof r.label_source === "string" ? r.label_source : null);

export function importFactsFromSync(dataDir: string, syncDir: string): { inserted: number; updated: number; skipped: number } {
  const inPath = join(syncDir, FACTS_FILENAME);
  if (!existsSync(inPath)) return { inserted: 0, updated: 0, skipped: 0 };

  const raw = readFileSync(inPath, "utf-8");
  if (!raw.trim()) return { inserted: 0, updated: 0, skipped: 0 };

  const remote: ExportedFact[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      remote.push(withOwnTime(JSON.parse(trimmed)));
    } catch (e) {
      logger.warn(`[sync.facts] skipped malformed line: ${(e as Error).message}`);
    }
  }

  if (remote.length === 0) return { inserted: 0, updated: 0, skipped: 0 };

  const dbPath = join(dataDir, "memory.db");
  const db = openDatabaseSafe(dbPath);
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("busy_timeout = 5000");

    let inserted = 0;
    let updated = 0;
    let skipped = 0;

    // Pass 1: insert or update each fact by (kind, content, entities)
    // identity. Track a key -> local id map for pass 2 (invalidated_by).
    const idForKey = new Map<string, number>();

    const txn = db.transaction(() => {
      // This machine's fact for each identity, read once. A lookup per synced
      // fact scanned the whole table each time (no index covers the three
      // columns), so an import of N facts cost N scans: seconds at every start.
      const local = localFactsByIdentity(db);
      const quoteOf = quotesByFact(remote);
      const saidAt = new Map<string, number>();
      for (const r of remote) saidAt.set(identityKey(r), Math.max(r.timestamp, saidAt.get(identityKey(r)) ?? 0));
      const replacedBy = (key: string): ReplacedBy => ({ id: mergeTarget(local.get(key))?.id, saidAt: saidAt.get(key) ?? 0 });
      const insertStmt = db.prepare(
        `INSERT INTO facts (kind, content, entities, confidence, evidence_for, evidence_against,
                            source_file, source_line, timestamp, last_updated,
                            valid_from, valid_to, invalidation_reason,
                            provenance, occurred_at, source_message_id, user_quote, user_quote_heard, label_source, order_proven_at, proven_at, ended_as_of)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const updateStmt = db.prepare(
        `UPDATE facts SET valid_to = ?, invalidated_by = CASE WHEN ? IS NULL THEN NULL ELSE invalidated_by END, invalidation_reason = ?, ended_as_of = ?, last_updated = ?
         WHERE id = ?`
      );
      const touchStmt = db.prepare("UPDATE facts SET last_updated = ? WHERE id = ?");
      // The sweeps judge which of two facts is newer by this time.
      const sayLaterStmt = db.prepare("UPDATE facts SET timestamp = ?, order_proven_at = ?, proven_at = ? WHERE id = ?");

      const lines = inOrderOfChange(remote);
      const lastOf = new Map(lines.map((r) => [identityKey(r), r]));
      for (const r of lines) {
        const key = identityKey(r);
        const existing = mergeTarget(local.get(key));

        if (!existing) {
          // Erased here at the user's request: another machine's copy is not
          // a reason to bring it back.
          if (isErased(db, r)) { skipped++; continue; }
          const quote = quoteOf(r);
          try {
            const res = insertStmt.run(
              r.kind, r.content, r.entities, r.confidence,
              // A machine not yet updated still writes repeated sources.
              uniqueEvidenceJson(r.evidence_for), r.evidence_against,
              r.source_file, r.source_line, r.timestamp, r.last_updated,
              r.valid_from, r.valid_to, r.invalidation_reason,
              r.provenance ?? null, r.occurred_at ?? null, r.source_message_id ?? null,
              quote?.text ?? null, quote?.heard ? 1 : null, labelSourceOf(r), r.order_proven_at ?? null, r.proven_at ?? null, r.valid_to == null ? null : r.ended_as_of ?? null
            );
            const newId = res.lastInsertRowid as number;
            idForKey.set(key, newId);
            // A later line with the same identity must find this row, as a
            // query would have.
            local.set(key, [...(local.get(key) ?? []), { id: newId, timestamp: r.timestamp, last_updated: r.last_updated, valid_to: r.valid_to ?? null, source_file: r.source_file, provenance: r.provenance ?? null,
              occurred_at: r.occurred_at ?? null, order_proven_at: r.order_proven_at ?? null, proven_at: r.proven_at ?? null, ended_as_of: r.ended_as_of ?? null, invalidation_reason: r.invalidation_reason }]);
            // No trigger writes a fact's search row, mentions or relation
            // edges: without them it is invisible to search, name recall and
            // graph traversal on this machine. The same call a locally
            // learned fact gets.
            linkFact(db, true, newId, r.content, entityNames(r.entities));

            inserted++;
          } catch (e) {
            const msg = (e as Error).message;
            if (msg.includes("UNIQUE")) {
              skipped++;
            } else {
              logger.warn(`[sync.facts] insert failed: ${msg}`);
              skipped++;
            }
          }
          continue;
        }

        idForKey.set(key, existing.id);
        // An end that another line follows is history: applied, it would leave a fact that
        // was said again looking ended already, and the last end would go unjudged.
        if (existing.valid_to === null && r.valid_to != null && lastOf.get(key) !== r) { skipped++; continue; }

        // Existing fact — propagate validity changes only if remote is newer.
        // Its quote is left alone: one missing here may have been erased here. Only a
        // fact saved as the user's with nothing found of them gains their words from
        // a line that has them, as from a save that brings them, unless words were erased
        // that were quoted beside it.
        const words = quoteOf(r);
        if (words && existing.valid_to === null && !r.valid_to && isUnbacked(existing.source_file)
          && isUserReported({ sourceFile: r.source_file, provenance: r.provenance }) && !fromUntrustedSource(r.source_file)
          && !local.get(key)!.some((fact) => quoteErased(db, fact.id))) {
          gainTheirWords(db, existing.id, { sourceFile: r.source_file, labelSource: labelSourceOf(r), provenance: r.provenance ?? null, quote: words.text, heard: words.heard });
          existing.source_file = r.source_file;
        }
        const later = saidLater(r, existing);
        const remoteNewer = r.last_updated > existing.last_updated || (later && r.last_updated === existing.last_updated);
        const validityDiffers = (existing.valid_to ?? null) !== (r.valid_to ?? null);
        const saidSince = existing.valid_to !== null && saidSinceEnded(r, existing);
        if (remoteNewer && endsUnproven(db, r, existing, r.invalidated_by_key ? replacedBy(identityKey(r.invalidated_by_key)) : undefined)) {
          // The change made last here, so the machine that ended it has it back.
          existing.last_updated = r.last_updated + 1;
          touchStmt.run(existing.last_updated, existing.id);
          skipped++;
        } else if ((remoteNewer && validityDiffers) || saidSince) {
          existing.valid_to = r.valid_to ?? null;
          existing.last_updated = remoteNewer ? r.last_updated : existing.last_updated + 1;
          existing.ended_as_of = existing.valid_to === null ? null : r.ended_as_of ?? null;
          existing.invalidation_reason = r.invalidation_reason;
          updateStmt.run(existing.valid_to, existing.valid_to, r.invalidation_reason, existing.ended_as_of, existing.last_updated, existing.id);
          updated++;
        } else {
          skipped++;
        }
        // What is proven of a statement stays so, whichever machine it was said on.
        const provenLater = theirs(r) && (r.proven_at ?? 0) > (existing.proven_at ?? 0);
        if ((later || provenLater) && r.valid_to == null && existing.valid_to === null) {
          if (later) [existing.timestamp, existing.order_proven_at] = [r.timestamp, r.order_proven_at ?? null];
          if (provenLater) existing.proven_at = r.proven_at!;
          sayLaterStmt.run(existing.timestamp, existing.order_proven_at, existing.proven_at, existing.id);
        }
      }

      // Pass 2: resolve invalidated_by and refused_against references using the freshly-built
      // identity → local-id map.
      // A fact may have ended more than once: only the line of the end it has says for what.
      const linkStmt = db.prepare("UPDATE facts SET invalidated_by = ? WHERE id = ? AND valid_to = ?");
      for (const r of remote) {
        const factId = idForKey.get(identityKey(r));
        if (factId !== undefined && Array.isArray(r.refused_against_keys)) noteRefused(db, factId, r.refused_against_keys.flatMap((key) => idForKey.get(identityKey(key)) ?? []));
        if (!r.invalidated_by_key) continue;
        const replacementId = idForKey.get(identityKey(r.invalidated_by_key));
        if (factId !== undefined && replacementId !== undefined) {
          linkStmt.run(replacementId, factId, r.valid_to);
        }
      }
    });

    installFactEvents(db);
    withFactActor(db, "sync", txn);

    return { inserted, updated, skipped };
  } finally {
    db.close();
  }
}

