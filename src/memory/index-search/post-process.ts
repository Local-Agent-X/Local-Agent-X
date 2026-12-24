import { basename } from "node:path";
import type Database from "better-sqlite3";
import { PROFILE_SOURCES, type FactKind, type MemoryConfig, type MemorySearchResult } from "../types.js";
import { applyTemporalDecay } from "../search-helpers.js";
import { mmrRerank } from "../mmr.js";
import { parseDateRange, dateInRange } from "../date-parser.js";
import { slugify } from "../utils.js";
import { chunkLocalDay } from "../retrieval-format.js";
import { projectDocPathPrefix } from "../project-docs/paths.js";

const IMPORT_SOURCE_TYPES = new Set([
  "import", "chatgpt-import", "claude-import", "codex-import", "slack-import",
]);

export function postProcess(
  db: InstanceType<typeof Database>,
  config: MemoryConfig,
  results: MemorySearchResult[],
  maxResults: number,
  minScore: number,
  options?: { since?: Date; entities?: string[]; kind?: FactKind; project?: string; sourceType?: string; dateFrom?: string; dateTo?: string; query?: string; sessionId?: string; crossSession?: boolean; projectId?: string }
): MemorySearchResult[] {
  // A project document reaches only a search for its own project, whatever
  // the session scope (the same rule as index-search/scope-where.ts).
  const ownProject = options?.projectId ? projectDocPathPrefix(options.projectId) : null;
  results = results.filter((r) => r.source !== "project-doc" || (!!ownProject && r.path.startsWith(ownProject)));

  // Source is the scope authority. Session-scoped rows fail closed unless an
  // exact active-session id is present; metadata cannot relabel them profile.
  if (!options?.crossSession) {
    const sid = options?.sessionId;
    results = results.filter((r) => {
      const importType = r.metadata?.source_type;
      const canonicalImport = r.path.startsWith("import/")
        && (r.source === "import" || r.source === "session")
        && !!importType
        && IMPORT_SOURCE_TYPES.has(importType);
      if (canonicalImport || r.source === "project-doc") return true;
      if (r.source !== "import" && PROFILE_SOURCES.includes(r.source)) return true;
      return !!sid && r.metadata?.session_id === sid;
    });
  }

  // applySessionGrouping intentionally boosts results that share a session
  // with other top hits — it's a cross-session move. Only run it when the
  // caller is explicitly searching across sessions.
  if (options?.crossSession) {
    results = applySessionGrouping(results);
  }

  // `since` keeps hits said on or after that day, by each hit's own local day
  // (a chat transcript's path holds no date). It read only a date-named file's
  // name, so every chat passed: a spoken "how did the interview go" searched
  // since yesterday and got the day before's practice questions, and the
  // debrief never made the cut (2026-11-11). Applied before the top-N cut.
  if (options?.since) {
    const sinceDay = options.since.toISOString().slice(0, 10);
    results = results.filter((r) => {
      const day = chunkLocalDay(r.metadata) ?? basename(r.path).match(/^(\d{4}-\d{2}-\d{2})/)?.[1];
      return !day || day >= sinceDay;
    });
  }

  if (options?.query) {
    results = applyQueryDates(results, options.query);
  }

  if (config.temporalDecayEnabled) {
    results = applyTemporalDecay(results, config.temporalHalfLifeDays);
  }

  if (config.mmrEnabled) {
    results = mmrRerank(results, maxResults, config.mmrLambda);
  }

  if (options?.entities && options.entities.length > 0) {
    const slugs = new Set(options.entities.map((e) => slugify(e)));
    results = results.filter((r) => {
      if (!r.entities || r.entities.length === 0) return true;
      return r.entities.some((e) => slugs.has(slugify(e)));
    });
  }

  if (options?.project || options?.sourceType) {
    results = results.filter((r) => {
      const meta = r.metadata;
      if (!meta) return false;
      if (options.project && meta.project !== options.project) return false;
      if (options.sourceType && meta.source_type !== options.sourceType) return false;
      return true;
    });
  }

  // Explicit date_from / date_to compare each hit's LOCAL day, and keep a hit
  // with no date (an entity page holds facts from many days) — as the
  // query-parsed range above does. Comparing the stored UTC day, and dropping
  // every undated hit, returned 0 for "today" while the user's message and
  // its fact were both indexed (qwen3.6:27b eval, 2026-10-13).
  if (options?.dateFrom || options?.dateTo) {
    const from = options.dateFrom?.slice(0, 10);
    const to = options.dateTo?.slice(0, 10);
    results = results.filter((r) => {
      const day = chunkLocalDay(r.metadata);
      if (!day) return true;
      return (!from || day >= from) && (!to || day <= to);
    });
  }

  return results.filter((r) => r.score >= minScore).slice(0, maxResults);
}

/** A period the query states outright drops the dated hits outside it, unless no
 *  hit is inside. A vague one ("recently") lifts the hits inside it, and a day or
 *  month the query spells out lifts the hits dated in it. */
function applyQueryDates(results: MemorySearchResult[], query: string): MemorySearchResult[] {
  const range = parseDateRange(query);
  if (!range) return results;
  if (range.confidence === "hard" && results.some((r) => dateInRange(r.metadata?.date, range))) {
    results = results.filter((r) => !r.metadata?.date || dateInRange(r.metadata.date, range));
  }
  if (range.confidence === "soft") liftDated(results, 0.20, (date) => dateInRange(date, range));
  if (range.named.length > 0) liftDated(results, 0.15, (date) => range.named.some((n) => date.includes(n)));
  return results;
}

/** Lift the hits whose date matches, and sort. Each lift sorts for itself: hits it
 *  brings level at the cap of 1 stay in the order the lift before it gave them. */
function liftDated(results: MemorySearchResult[], boost: number, matches: (date: string) => boolean): void {
  for (const r of results) {
    if (r.metadata?.date && matches(r.metadata.date)) r.score = Math.min(1, r.score + boost);
  }
  results.sort((a, b) => b.score - a.score);
}

export function applyGraphBoost(
  traverseFromFn: (entity: string, maxHops: number) => Set<string>,
  results: MemorySearchResult[],
  query: string
): MemorySearchResult[] {
  if (results.length === 0) return results;

  const candidates = new Set<string>();
  const words = query.split(/\s+/);
  for (const w of words) {
    const clean = w.replace(/[^a-zA-Z0-9-]/g, "");
    if (clean.length >= 2 && /^[A-Z]/.test(w)) {
      candidates.add(slugify(clean));
    }
  }
  if (candidates.size < 2) return results;

  const connectedEntities = new Set<string>();
  for (const entity of candidates) {
    const reachable = traverseFromFn(entity, 1);
    for (const r of reachable) connectedEntities.add(r);
  }
  if (connectedEntities.size === 0) return results;

  if (connectedEntities.size >= 15) return results;

  const GRAPH_BOOST = 0.08;
  for (const r of results) {
    if (!r.entities || r.entities.length === 0) continue;
    const hit = r.entities.some((e) => connectedEntities.has(slugify(e)));
    if (hit) {
      r.score = Math.min(1, r.score + GRAPH_BOOST);
    }
  }

  results.sort((a, b) => b.score - a.score);
  return results;
}

function applySessionGrouping(results: MemorySearchResult[]): MemorySearchResult[] {
  if (results.length === 0) return results;
  const sessionScores = new Map<string, number>();
  for (const r of results) {
    const sid = r.metadata?.session_id;
    if (!sid) continue;
    const existing = sessionScores.get(sid) || 0;
    if (r.score > existing) sessionScores.set(sid, r.score);
  }
  if (sessionScores.size === 0) return results;

  const GROUPING_BOOST = 0.2;
  for (const r of results) {
    const sid = r.metadata?.session_id;
    if (!sid) continue;
    const topScore = sessionScores.get(sid) || 0;
    if (r.score < topScore) {
      r.score = Math.min(1, r.score + topScore * GROUPING_BOOST);
    }
  }

  results.sort((a, b) => b.score - a.score);
  return results;
}
