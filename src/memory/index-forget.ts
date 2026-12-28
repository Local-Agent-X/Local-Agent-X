import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { FactKind, RetainedFact } from "./types.js";
import { atomicWriteFileSync, escapeLike, slugify } from "./utils.js";
import { importPathsOfConversation } from "./import-recall.js";
import { recallByEntity } from "./index-facts.js";
import { localDate } from "./retrieval-format.js";
import { factTrustSuffix } from "./fact-provenance-label.js";
import { eraseFactHistory, eraseUserQuotes, withFactActor } from "./fact-events.js";
import { writeEntityPage } from "./entity-page-write.js";
import { pageRebuiltLine } from "./entity-page-lines.js";

export const MAX_FACTS_PER_ENTITY = 50;
export const MAX_FACTS_PER_KIND = 15;

/**
 * Erase facts at the user's explicit request (memory_forget, confirmed): the
 * one path that deletes a fact. The change log keeps that each was there and
 * when it went, not what it said, and sync never brings it back from another
 * machine (fact-events.ts eraseFactHistory).
 *
 * A fact that holds the words only in its quote of the user stays, without the quote.
 * Returns how many facts were deleted.
 */
export function forgetFacts(
  db: InstanceType<typeof Database>,
  hasFts: boolean,
  entitiesDir: string,
  setDirty: () => void,
  reindexEntity: (slug: string) => void,
  pattern: string
): number {
  const facts = db.prepare("SELECT id, kind, content, entities FROM facts WHERE content LIKE ? ESCAPE '\\'").all(`%${escapeLike(pattern)}%`) as
    Array<{ id: number; kind: string; content: string; entities: string }>;
  const quoting = findFactsQuoting(db, pattern);
  const affectedEntities = new Set<string>();
  withFactActor(db, "user:erase", () => {
    for (const f of facts) {
      const mentions = db.prepare("SELECT entity_slug FROM entity_mentions WHERE fact_id = ?").all(f.id) as Array<{ entity_slug: string }>;
      for (const m of mentions) affectedEntities.add(m.entity_slug);
      db.prepare("DELETE FROM entity_mentions WHERE fact_id = ?").run(f.id);
      if (hasFts) try { db.prepare("DELETE FROM facts_fts WHERE rowid = ?").run(f.id); } catch {}
      const hash = createHash("sha256").update(f.content).digest("hex");
      try { db.prepare("DELETE FROM embedding_cache WHERE hash = ?").run(hash); } catch {}
      db.prepare("DELETE FROM facts WHERE id = ?").run(f.id);
    }
    eraseFactHistory(db, facts);
    eraseUserQuotes(db, quoting.map((f) => f.id), pattern);
  });
  refreshEntityPagesAfterDelete(db, entitiesDir, setDirty, reindexEntity, affectedEntities);
  return facts.length;
}

/** After facts are deleted, rebuild the page of each entity that named them
 *  from what the Facts DB still holds, and remove the page of an entity left
 *  with none. Collect the slugs before the delete: it takes the
 *  entity_mentions rows with it. */
export function refreshEntityPagesAfterDelete(
  db: InstanceType<typeof Database>,
  entitiesDir: string,
  setDirty: () => void,
  reindexEntity: (slug: string) => void,
  slugs: Iterable<string>
): void {
  for (const slug of slugs) {
    const remaining = recallByEntity(db, slug, MAX_FACTS_PER_ENTITY);
    if (remaining.length > 0) {
      updateEntityPage(db, entitiesDir, setDirty, reindexEntity, slug, remaining);
    } else {
      const entityPath = join(entitiesDir, `${slug}.md`);
      // Dirty so the next sync drops the removed page's chunks from search.
      // The unlink throws only when the entity never had a page to remove.
      try { unlinkSync(entityPath); setDirty(); } catch {}
    }
  }
}

export function findFacts(
  db: InstanceType<typeof Database>,
  pattern: string
): Array<{ id: number; content: string; entities: string[] }> {
  const rows = db.prepare("SELECT id, content, entities FROM facts WHERE content LIKE ? ESCAPE '\\'").all(`%${escapeLike(pattern)}%`) as Array<{ id: number; content: string; entities: string }>;
  return rows.map(r => ({ id: r.id, content: r.content, entities: JSON.parse(r.entities || "[]") }));
}

/** Facts that hold `pattern` in a quote of the user, their own or one in their log, and
 *  not in their own text. */
export function findFactsQuoting(
  db: InstanceType<typeof Database>,
  pattern: string
): Array<{ id: number; content: string; entities: string[]; quote: string }> {
  const like = `%${escapeLike(pattern)}%`;
  const rows = db.prepare(`
    WITH quoted(id, quote) AS (SELECT id, user_quote FROM facts
      UNION SELECT fact_id, json_extract(before, '$.user_quote') FROM fact_events
      UNION SELECT fact_id, json_extract(after, '$.user_quote') FROM fact_events)
    SELECT f.id, f.content, f.entities, MIN(quote) AS user_quote FROM quoted JOIN facts f ON f.id = quoted.id
    WHERE quote LIKE ? ESCAPE '\\' AND f.content NOT LIKE ? ESCAPE '\\' GROUP BY f.id`)
    .all(like, like) as Array<{ id: number; content: string; entities: string; user_quote: string }>;
  return rows.map((r) => ({ id: r.id, content: r.content, entities: JSON.parse(r.entities || "[]"), quote: r.user_quote }));
}

/** Rows whose path holds the pattern as whole path segments: 'import/chatgpt'
 *  takes that import source and not 'import/chatgpt-old', and a pattern ending
 *  in one conversation's id never takes an id that merely starts with it. */
const PATH_HOLDS = "('/' || replace(path, '\\', '/') || '/') LIKE ? ESCAPE '\\'";

function pathHoldsArg(pathPattern: string): string {
  const segments = pathPattern.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  return `%/${escapeLike(segments)}/%`;
}

function forgetChunksWhere(
  db: InstanceType<typeof Database>,
  hasFts: boolean,
  hasVec: boolean,
  pathClause: typeof PATH_HOLDS | "path = ?",
  pathArg: string
): number {
  const run = db.transaction(() => {
    const chunks = db.prepare(`SELECT id, hash FROM chunks WHERE ${pathClause}`).all(pathArg) as Array<{ id: number; hash: string }>;
    for (const c of chunks) {
      if (hasFts) try { db.prepare("DELETE FROM chunks_fts WHERE rowid = ?").run(c.id); } catch {}
      if (hasVec) try { db.prepare("DELETE FROM chunks_vec WHERE chunk_id = ?").run(c.id); } catch {}
      try { db.prepare("DELETE FROM embedding_cache WHERE hash = ?").run(c.hash); } catch {}
    }
    db.prepare(`DELETE FROM chunks WHERE ${pathClause}`).run(pathArg);
    db.prepare(`DELETE FROM files WHERE ${pathClause}`).run(pathArg);
    return chunks.length;
  });
  return run();
}

/** Delete every chunk whose path holds `pathPattern` (the documented `path`
 *  pattern scope — 'import/chatgpt' clears a whole import source). */
export function forgetChunks(
  db: InstanceType<typeof Database>,
  hasFts: boolean,
  hasVec: boolean,
  pathPattern: string
): number {
  return forgetChunksWhere(db, hasFts, hasVec, PATH_HOLDS, pathHoldsArg(pathPattern));
}

/** Delete the chunks of exactly ONE indexed path — a search hit's path.
 *  Never widens to siblings that merely contain it (`notes/a.md.bak`,
 *  `x/notes/a.md`). */
export function forgetChunksAtPath(
  db: InstanceType<typeof Database>,
  hasFts: boolean,
  hasVec: boolean,
  path: string
): number {
  return forgetChunksWhere(db, hasFts, hasVec, "path = ?", path);
}

/** Forget exactly ONE imported conversation, by the paths it is indexed at.
 *  Ids nest (`sqlite-db1-messages-1` and `-10`), so a match on part of a path
 *  wiped other chats that then stayed listed as imported (2026-12-24). */
export function forgetConversation(
  db: InstanceType<typeof Database>,
  hasFts: boolean,
  hasVec: boolean,
  conversationId: string
): number {
  let deleted = 0;
  for (const path of importPathsOfConversation(db, conversationId)) {
    deleted += forgetChunksAtPath(db, hasFts, hasVec, path);
  }
  db.prepare("DELETE FROM conversation_ingest_log WHERE conversation_id = ?").run(conversationId);
  return deleted;
}

/** How many chunks forgetConversation would delete. */
export function countConversationChunks(db: InstanceType<typeof Database>, conversationId: string): number {
  const count = db.prepare("SELECT COUNT(*) as c FROM chunks WHERE path = ?");
  return importPathsOfConversation(db, conversationId)
    .reduce((n, path) => n + (count.get(path) as { c: number }).c, 0);
}

/** How many chunks forgetChunks would delete. */
export function countChunks(
  db: InstanceType<typeof Database>,
  pathPattern: string
): number {
  return (db.prepare(`SELECT COUNT(*) as c FROM chunks WHERE ${PATH_HOLDS}`).get(pathHoldsArg(pathPattern)) as { c: number }).c;
}

/** One fact as a page line: its content, when it happened, its source label
 *  and the message it was saved from. */
function factLine(fact: RetainedFact): string {
  const conf = fact.kind === "opinion" ? ` (confidence: ${fact.confidence.toFixed(2)})` : "";
  // The EVENT date when the source carried one, never the write time.
  // Falling back to `timestamp` is what made a conversation from the 22nd
  // read as having happened on the 23rd, because that is when the
  // consolidation pass that recorded it happened to run.
  const occurred = fact.occurredAt != null ? localDate(fact.occurredAt) : null;
  const recorded = localDate(fact.timestamp);
  const when = occurred !== null
    ? `*${occurred}*`
    : `*date unknown* (recorded ${recorded})`;
  // Each line keeps its source, as core memory and entity context do: this
  // page is what memory_search returns, and without the label a fact the
  // user told the agent read as untrusted text the agent could not back up
  // (qwen3.6-27b, hold-sourced-claim, 2026-10-18: searched, then "you never
  // said that") — and a fact saved from web content lost its UNTRUSTED mark.
  // The message it was saved from, as memory_recall prints it:
  // search_past_sessions(message_id) reads the user's own words there,
  // which memory_search (this session only) never returns.
  const from = fact.sourceMessageId ? ` (from message ${fact.sourceMessageId})` : "";
  return `- ${fact.content}${conf} — ${when}${factTrustSuffix(fact.sourceFile, fact.labelSource)}${from}`;
}

const MAX_REPLACED_PER_ENTITY = 15;

/**
 * The entity's replaced facts (ended by a newer one), newest replacement first, each saying when it
 * stopped being current and what replaced it. A replaced fact is history, not
 * gone: "what was my old dose?" is answered from here, and a replacement made
 * in error is visible on the page rather than silently missing.
 */
function replacedSection(db: InstanceType<typeof Database>, slug: string): string[] {
  const replaced = recallByEntity(db, slug, MAX_FACTS_PER_ENTITY * 4, { includeInvalidated: true })
    // Replaced, not forgotten: a fact the user asked to forget ends with no
    // replacement and must not come back as history.
    .filter((f) => f.validTo != null && f.invalidatedBy != null)
    .sort((a, b) => (b.validTo ?? 0) - (a.validTo ?? 0))
    .slice(0, MAX_REPLACED_PER_ENTITY);
  if (replaced.length === 0) return [];
  const contentOf = db.prepare("SELECT content FROM facts WHERE id = ?");
  const lines = ["## Earlier (replaced — history, no longer current)", ""];
  for (const fact of replaced) {
    const by = fact.invalidatedBy != null
      ? (contentOf.get(fact.invalidatedBy) as { content: string } | undefined)?.content
      : undefined;
    lines.push(`${factLine(fact)} — replaced ${localDate(fact.validTo!)}${by ? ` by: ${by}` : ""}`);
  }
  lines.push("");
  return lines;
}

export function updateEntityPage(
  db: InstanceType<typeof Database>,
  entitiesDir: string,
  setDirty: () => void,
  reindexEntity: (slug: string) => void,
  slug: string,
  recentFacts: RetainedFact[]
): void {
  const allFacts = recallByEntity(db, slug, MAX_FACTS_PER_ENTITY);
  const displayName =
    recentFacts[0]?.entities.find((e) => slugify(e) === slug) || slug;

  const byKind = new Map<FactKind, RetainedFact[]>();
  for (const fact of allFacts) {
    if (!byKind.has(fact.kind)) byKind.set(fact.kind, []);
    const arr = byKind.get(fact.kind)!;
    if (arr.length < MAX_FACTS_PER_KIND) {
      arr.push(fact);
    }
  }

  // "Last reflected" is a MAINTENANCE timestamp — when this page was last
  // rebuilt — and it is kept because consolidation timing is what you want when
  // debugging why recall looks the way it does. It is relabelled because it used
  // to be the only date on the page, and a reader (model or human) takes the one
  // date on a page to be the date of the thing it describes. Per-fact event
  // dates are rendered below; this line is explicitly not one of them.
  const lines: string[] = [
    `# ${displayName}`,
    "",
    pageRebuiltLine(localDate(Date.now())),
    "",
  ];

  const kindLabels: Record<FactKind, string> = {
    world: "Facts",
    experience: "Experience",
    opinion: "Opinions & Preferences",
    observation: "Observations",
  };

  for (const [kind, label] of Object.entries(kindLabels) as [FactKind, string][]) {
    const facts = byKind.get(kind);
    if (!facts || facts.length === 0) continue;

    lines.push(`## ${label}`, "");
    for (const fact of facts) lines.push(factLine(fact));
    lines.push("");
  }
  lines.push(...replacedSection(db, slug));

  const entityPath = join(entitiesDir, `${slug}.md`);
  // A busy page is rebuilt later from the DB (entity-page-write.ts): the facts
  // have already landed, so the caller's save stands.
  const written = writeEntityPage(entityPath, lines.join("\n"),
    () => updateEntityPage(db, entitiesDir, setDirty, reindexEntity, slug, recentFacts));
  if (!written) return;
  setDirty();
  reindexEntity(slug);
}

/** Format 2 labels each fact's source on the page. A page is otherwise rebuilt
 *  only when one of its facts changes, so pages written before it would keep
 *  showing facts saved from web content without their UNTRUSTED mark. */
/** Format 3 drops what the consolidation pass wrote. It appended
 *  `### Consolidated <date>` blocks of daily-log lines with no source label, and
 *  created `### Facts` pages for entities the Facts DB never held. Both ran to
 *  the end of the file, and this page format uses only `##` headings. Format 4
 *  adds the message each fact was saved from. Format 5 adds the replaced facts
 *  as history. */
const ENTITY_PAGE_FORMAT = "5";
const CONSOLIDATION_HEADING = /^### (?:Consolidated \d{4}-\d{2}-\d{2}|Facts)$/m;

/** Cut a page with no facts in the DB at its first consolidation heading. A
 *  page left with no fact lines is removed, as forgetFacts removes a page whose
 *  last fact is gone. The cut lines came from daily logs, which stay on disk
 *  and indexed. Returns whether the page changed. */
function dropConsolidationLines(entityPath: string, setDirty: () => void): boolean {
  const page = readFileSync(entityPath, "utf-8");
  const at = page.search(CONSOLIDATION_HEADING);
  if (at < 0) return false;
  const kept = page.slice(0, at).trimEnd();
  if (/^- /m.test(kept)) atomicWriteFileSync(entityPath, `${kept}\n`);
  else unlinkSync(entityPath);
  setDirty();
  return true;
}

/** Rebuild every existing entity page once per format change. Pages that were
 *  never written stay unwritten. Returns how many were rebuilt or cut. */
export function rebuildEntityPagesOnce(
  db: InstanceType<typeof Database>,
  entitiesDir: string,
  setDirty: () => void,
  reindexEntity: (slug: string) => void,
): number {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'entity_page_format'").get() as { value: string } | undefined;
  if (row?.value === ENTITY_PAGE_FORMAT) return 0;
  const slugs = existsSync(entitiesDir)
    ? readdirSync(entitiesDir).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3))
    : [];
  let rebuilt = 0;
  for (const slug of slugs) {
    const facts = recallByEntity(db, slug, 1);
    if (facts.length > 0) {
      updateEntityPage(db, entitiesDir, setDirty, reindexEntity, slug, facts);
      rebuilt++;
    } else if (dropConsolidationLines(join(entitiesDir, `${slug}.md`), setDirty)) {
      rebuilt++;
    }
  }
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('entity_page_format', ?)").run(ENTITY_PAGE_FORMAT);
  return rebuilt;
}
