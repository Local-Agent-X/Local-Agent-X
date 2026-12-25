import type Database from "better-sqlite3";

// Imported conversation history carries an ingest-owned import/<format>/<id>
// path plus an exact importer source type. Current rows use source='import';
// the source='session' branch preserves legitimate pre-v10 rows until schema
// migration canonicalizes them. Each carries a per-conversation date in
// metadata JSON ({source_type, session_id, date}). recallByTime (Facts DB) and
// the daily-log files never see them, so a calendar-date recall for an imported
// era came back empty — and the agent wrongly concluded the history "predates"
// what it has. These read imports straight from the chunk store by their stored
// date, with no embeddings or FTS, so they answer regardless of index state.
// (claude-import chunks lack a date and are reachable via free-text search.)
const IMPORT_FILTER = `
  source IN ('import', 'session')
  AND path LIKE 'import/%'
  AND json_extract(metadata, '$.source_type') IN
      ('chatgpt-import', 'claude-import', 'codex-import', 'slack-import', 'import')
`;

export interface ImportChunkEntry {
  date: string;
  sessionId: string | null;
  path: string;
  text: string;
  truncated: boolean;
}

interface RangeOpts {
  maxRows?: number;
  maxCharsPerChunk?: number;
  maxTotalChars?: number;
}

const isoDay = (d: Date): string =>
  new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
    .toISOString()
    .slice(0, 10);

/**
 * Imported-conversation chunks whose stored date falls in [since, until]
 * (inclusive, UTC days; `until` defaults to `since`). Oldest→newest, bounded
 * by the opts caps so a wide window can't dump the whole import.
 */
export function recallImportsByDate(
  db: InstanceType<typeof Database>,
  since: Date,
  until?: Date,
  opts: RangeOpts = {},
): ImportChunkEntry[] {
  const maxRows = opts.maxRows ?? 24;
  const maxCharsPerChunk = opts.maxCharsPerChunk ?? 1500;
  const maxTotalChars = opts.maxTotalChars ?? 16_000;

  const from = isoDay(since);
  const to = isoDay(until ?? since);
  if (to < from) return [];

  let rows: Array<{ date: string | null; session_id: string | null; path: string; text: string }>;
  try {
    rows = db
      .prepare(
        `SELECT json_extract(metadata, '$.date') AS date,
                json_extract(metadata, '$.session_id') AS session_id,
                path, text
           FROM chunks
          WHERE ${IMPORT_FILTER}
            AND json_extract(metadata, '$.date') >= ?
            AND json_extract(metadata, '$.date') <= ?
          ORDER BY date ASC, start_line ASC
          LIMIT ?`,
      )
      .all(from, to, maxRows) as typeof rows;
  } catch {
    return [];
  }

  const entries: ImportChunkEntry[] = [];
  let total = 0;
  for (const r of rows) {
    if (total >= maxTotalChars || !r.date) continue;
    let text = (r.text || "").trim();
    if (!text) continue;
    let truncated = false;
    if (text.length > maxCharsPerChunk) {
      text = text.slice(0, maxCharsPerChunk);
      truncated = true;
    }
    const remaining = maxTotalChars - total;
    if (text.length > remaining) {
      text = text.slice(0, Math.max(0, remaining));
      truncated = true;
    }
    entries.push({ date: r.date, sessionId: r.session_id ?? null, path: r.path, text, truncated });
    total += text.length;
  }
  return entries;
}

/** The virtual path one imported conversation is indexed at. */
export function importConversationPath(source: string, conversationId: string): string {
  return `import/${source}/${conversationId}`;
}

/**
 * Every indexed path that belongs to exactly this imported conversation: the
 * one its import recorded, and any import/<format>/ path whose whole remainder
 * is the id (chunks of an import that stopped before it was recorded).
 */
export function importPathsOfConversation(db: InstanceType<typeof Database>, conversationId: string): string[] {
  const logged = db
    .prepare("SELECT source_format FROM conversation_ingest_log WHERE conversation_id = ?")
    .get(conversationId) as { source_format: string } | undefined;
  // "import0" is the first string after every "import/…" one.
  const indexed = db
    .prepare(
      `SELECT DISTINCT path FROM chunks
        WHERE path >= 'import/' AND path < 'import0'
          AND instr(substr(path, 8), '/') > 0
          AND substr(path, 8 + instr(substr(path, 8), '/')) = ?`
    )
    .all(conversationId) as Array<{ path: string }>;
  const paths = new Set(indexed.map((r) => r.path));
  if (logged) paths.add(importConversationPath(logged.source_format, conversationId));
  return [...paths];
}

/** Is `path` an import/<format>/<id> virtual path — addressable only through
 *  the chunk store, never the memory dir. */
export function isImportPath(path: string): boolean {
  return path.startsWith("import/");
}

/**
 * The full text of one imported conversation by its virtual path, chunks in
 * their original order. This is how memory_get opens the `import/…` paths that
 * memory_search / memory_recall hand out: there is no file behind them. Null
 * when nothing is indexed at that path.
 */
export function readImportConversation(
  db: InstanceType<typeof Database>,
  path: string,
): string | null {
  const rows = db
    .prepare("SELECT text FROM chunks WHERE path = ? ORDER BY start_line ASC, id ASC")
    .all(path) as Array<{ text: string | null }>;
  if (rows.length === 0) return null;
  return rows.map((r) => (r.text || "").trim()).filter(Boolean).join("\n\n");
}

/**
 * Imported-history dates within `windowDays` of `target`, deduped and sorted.
 * Lets an empty-date answer point at nearby IMPORT days (not just the agent's
 * own daily-log era), so a 2025 miss surfaces 2025 import dates instead of the
 * agent inferring its history "starts" in 2026. Excludes the target date
 * itself — if that day had imports we wouldn't be in the empty branch.
 */
export function listNearbyImportDates(
  db: InstanceType<typeof Database>,
  target: Date,
  windowDays = 12,
): string[] {
  const center = isoDay(target);
  const lo = isoDay(new Date(target.getTime() - windowDays * 86_400_000));
  const hi = isoDay(new Date(target.getTime() + windowDays * 86_400_000));
  try {
    const rows = db
      .prepare(
        `SELECT DISTINCT json_extract(metadata, '$.date') AS date
           FROM chunks
          WHERE ${IMPORT_FILTER}
            AND json_extract(metadata, '$.date') >= ?
            AND json_extract(metadata, '$.date') <= ?
          ORDER BY date ASC LIMIT 24`,
      )
      .all(lo, hi) as Array<{ date: string | null }>;
    return rows.map((r) => r.date).filter((d): d is string => !!d && d !== center);
  } catch {
    return [];
  }
}
