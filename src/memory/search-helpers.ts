/**
 * Search helpers — pure ranking, fusion, re-ranking and result-shaping functions.
 *
 * These take data in and return data out. No DB access, no class state.
 * Used by MemoryIndex's search pipeline.
 */
import { basename } from "node:path";
import type {
  CanonicalSource, Chunk, ChunkMetadata, ChunkSourceType, MemoryProvenance,
  MemorySearchResult, MemoryTaintStatus, MemoryTrustStatus,
} from "./types.js";
import { jaccardSimilarity } from "./text-utils.js";
import { entityMentions } from "./utils.js";
import { aboutSender } from "./message-sender.js";
import { describeWhen, excerptAround, othersWordsOf, withSenderShown, userWordsOf } from "./retrieval-format.js";

// ── Result converter ──

const SOURCE_TYPE_DEFAULTS: Record<CanonicalSource, ChunkSourceType> = {
  entity: "entity-page",
  "daily-log": "memory-file",
  mind: "memory-file",
  "session-summary": "memory-file",
  session: "agent-x-session",
  personality: "memory-file",
  import: "import",
  "project-doc": "project-file",
  inbox: "inbox-item",
};

const IMPORT_SOURCE_TYPES = new Set<ChunkSourceType>([
  "chatgpt-import", "claude-import", "codex-import", "slack-import", "import",
]);

const IMPORT_LABELS: Partial<Record<ChunkSourceType, string>> = {
  "chatgpt-import": "Imported ChatGPT conversation",
  "claude-import": "Imported Claude conversation",
  "codex-import": "Imported Codex conversation",
  "slack-import": "Imported Slack conversation",
  import: "Imported conversation",
};

function canonicalSourceType(source: string, declared: unknown): string {
  if (source === "import" && IMPORT_SOURCE_TYPES.has(declared as ChunkSourceType)) {
    return declared as string;
  }
  return SOURCE_TYPE_DEFAULTS[source as CanonicalSource] ?? "legacy";
}

function sourceLabel(source: string, sourceType: string): string {
  if (source === "import") {
    return IMPORT_LABELS[sourceType as ChunkSourceType] ?? "Imported conversation";
  }
  const labels: Partial<Record<CanonicalSource, string>> = {
    entity: "Entity memory page",
    "daily-log": "Daily memory log",
    mind: "Legacy mind memory",
    "session-summary": "Session summary",
    session: "Local session transcript",
    personality: "Local profile memory",
    "project-doc": "Project document",
    inbox: "What LAX told the user (their inbox)",
  };
  return labels[source as CanonicalSource]
    ?? `Legacy memory (${source.trim() || "unknown source"})`;
}

function defaultTrust(source: string): MemoryTrustStatus {
  if (source === "session") return "mixed";
  // An inbox item repeats outside text (a mail's sender and subject).
  if (source === "import" || source === "project-doc" || source === "inbox") return "untrusted";
  return "unknown";
}

export function describeChunkProvenance(
  source: string,
  metadata: ChunkMetadata | undefined,
): MemoryProvenance {
  const sourceType = canonicalSourceType(source, metadata?.source_type);
  const trust = defaultTrust(source);
  return {
    source,
    source_type: sourceType,
    session_id: typeof metadata?.session_id === "string" && metadata.session_id.trim()
      ? metadata.session_id.trim()
      : undefined,
    date: metadata?.date,
    when: describeWhen(metadata),
    message_ids: metadata?.message_ids,
    trust_status: metadata?.trust_status === "untrusted" ? "untrusted" : trust,
    taint_status: metadata?.taint_status === "tainted" ? "tainted" : "unknown",
    label: sourceLabel(source, sourceType) + (metadata?.sender ? ` (its message was ${aboutSender(metadata.sender)})` : ""),
  };
}

export function withChunkProvenance(
  source: string,
  metadata: ChunkMetadata,
): ChunkMetadata {
  const provenance = describeChunkProvenance(source, metadata);
  return {
    ...metadata,
    source_type: provenance.source_type as ChunkSourceType,
    session_id: provenance.session_id,
    trust_status: provenance.trust_status,
    taint_status: provenance.taint_status,
    provenance_label: provenance.label,
  };
}

/**
 * A search result that still carries its source chunk's DB `id`. The hybrid
 * rescore in search.ts must classify a merged result as vector-found or
 * keyword-only by chunk IDENTITY, not by `path:startLine` — chunkConversationPairs
 * stamps every split part of a long answer with the SAME startLine, so a
 * keyword-only later part would collide with a vector-found sibling and be
 * misclassified. Keeping the id here (instead of dropping it) lets the caller
 * key on the same identity `hybridMergeKey` uses.
 */
export type IdentifiedSearchResult = MemorySearchResult & { id?: number };

export function toSearchResult(
  chunk: Chunk & { score: number },
  snippetMaxChars: number,
  query?: string,
): IdentifiedSearchResult {
  const entities = entityMentions(chunk.text);

  let metadata = chunk.metadata;
  if (!metadata && (chunk as unknown as { metadataRaw?: string }).metadataRaw) {
    try { metadata = JSON.parse((chunk as unknown as { metadataRaw: string }).metadataRaw); } catch {}
  }

  const source = chunk.source as MemorySearchResult["source"];
  const provenance = describeChunkProvenance(source, metadata);
  metadata = withChunkProvenance(source, metadata ?? {});
  const { sender } = metadata;

  return {
    id: chunk.id,
    path: chunk.path,
    startLine: chunk.startLine,
    endLine: chunk.endLine,
    score: chunk.score,
    ...(() => { const e = excerptAround(withSenderShown(chunk.text, sender), query, snippetMaxChars); return { snippet: e.snippet, ...(e.window ? { snippetWindow: e.window } : {}) }; })(),
    ...(() => { const said = userWordsOf(chunk.text, sender); return said === undefined ? {} : { userSaid: excerptAround(said, query, snippetMaxChars).snippet }; })(),
    ...(() => { const o = othersWordsOf(chunk.text, sender); return o.length > 0 ? { othersSaid: o.map(({ label, words }) => label + excerptAround(words, query, snippetMaxChars).snippet).join("\n") } : {}; })(),
    source,
    entities: entities.length > 0 ? entities : undefined,
    metadata,
    provenance,
    updatedAt: chunk.updatedAt,
  };
}

// ── Hybrid merge (BM25 + vector) ──

/**
 * Identity key for hybrid dedup. Keys on the chunk's DB id when present —
 * `path:startLine` is NOT unique because chunkConversationPairs assigns the
 * same startLine to every split part of a long answer, which would merge
 * distinct chunks (summing their scores and dropping all but the first).
 * The hash is appended to the positional fallback for the same reason.
 */
function hybridMergeKey(chunk: Chunk): string {
  return chunk.id != null
    ? `id:${chunk.id}`
    : `loc:${chunk.path}:${chunk.startLine}:${chunk.hash}`;
}

/**
 * One hit per text of a path, before the two channels are scored together. The
 * keyword search runs before the query is embedded and the vector search after,
 * so a file indexed again in between answers the first from its old rows and the
 * second from its new ones, and the same text came back twice under two ids. A
 * keyword hit takes the id of the vector hit with its text, the newer row, so
 * everything after this sees one chunk found by both.
 */
export function foldSameText<T extends Chunk & { score: number }>(keyword: T[], vector: T[]): { keyword: T[]; vector: T[] } {
  const textKey = (c: Chunk) => `${c.path}\0${c.text.trim().replace(/\s+/g, " ")}`;
  const rowOf = new Map<string, number | undefined>();
  const once = (hits: T[]) => {
    const seen = new Set<string>();
    return hits.flatMap((hit) => {
      const key = textKey(hit);
      if (seen.has(key)) return [];
      seen.add(key);
      if (!rowOf.has(key)) rowOf.set(key, hit.id);
      const id = rowOf.get(key);
      return [id === hit.id ? hit : { ...hit, id }];
    });
  };
  const newer = once(vector);
  return { vector: newer, keyword: once(keyword) };
}

export function mergeHybridResults(
  keywordResults: Array<Chunk & { score: number }>,
  vectorResults: Array<Chunk & { score: number }>,
  vectorWeight: number,
  textWeight: number,
  snippetMaxChars: number,
  query?: string,
): IdentifiedSearchResult[] {
  const merged = new Map<
    string,
    { chunk: Chunk; vectorScore: number; textScore: number }
  >();

  for (const r of vectorResults) {
    merged.set(hybridMergeKey(r), { chunk: r, vectorScore: r.score, textScore: 0 });
  }

  for (const r of keywordResults) {
    const key = hybridMergeKey(r);
    const existing = merged.get(key);
    if (existing) {
      existing.textScore = r.score;
    } else {
      merged.set(key, { chunk: r, vectorScore: 0, textScore: r.score });
    }
  }

  const results: IdentifiedSearchResult[] = [];
  for (const [, entry] of merged) {
    const score = vectorWeight * entry.vectorScore + textWeight * entry.textScore;
    results.push(toSearchResult({ ...entry.chunk, score }, snippetMaxChars, query));
  }

  results.sort((a, b) => b.score - a.score);
  return results;
}

// ── Temporal decay (date-stamped files get older = lower score) ──

export function applyTemporalDecay(
  results: MemorySearchResult[],
  halfLifeDays: number
): MemorySearchResult[] {
  const now = Date.now();
  const lambda = Math.LN2 / halfLifeDays;

  return results.map((r) => {
    const dateMatch = basename(r.path).match(/^(\d{4}-\d{2}-\d{2})/);
    if (!dateMatch) return r;
    const fileDate = new Date(dateMatch[1]).getTime();
    if (isNaN(fileDate)) return r;
    const ageDays = Math.max(0, (now - fileDate) / (1000 * 60 * 60 * 24));
    const multiplier = Math.exp(-lambda * ageDays);
    return { ...r, score: r.score * multiplier };
  });
}
