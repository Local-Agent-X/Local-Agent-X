/**
 * Memory system — shared types, interfaces, and defaults.
 *
 * All cross-file types live here so modules can share them without
 * circular imports. Public types are re-exported from src/memory.ts.
 */

// Canonical promotion-origin value set, owned by promotion-gate.ts (which
// imports nothing from this module — the type-only import cannot cycle).
import type { MemoryContentOrigin } from "./promotion-gate.js";

// ── Configuration ──

export interface MemoryConfig {
  // Chunking
  chunkTokens: number;
  chunkOverlap: number;
  charsPerToken: number;

  // Search
  maxResults: number;
  minScore: number;
  candidateMultiplier: number;
  snippetMaxChars: number;

  // Hybrid weights
  vectorWeight: number;
  textWeight: number;

  // Temporal decay
  temporalDecayEnabled: boolean;
  temporalHalfLifeDays: number;

  // MMR diversity
  mmrEnabled: boolean;
  mmrLambda: number;

  // Embedding cache
  embeddingCacheMaxEntries: number;

  // Retry
  retryMaxAttempts: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;

  // Session delta tracking
  sessionDeltaBytes: number;
  sessionDeltaMessages: number;

  // Per-turn context injection ceilings (buildContextBlock). These bound
  // prompt cost on every turn — raise only with a measured before/after on
  // per-turn token size, not because more recall "seems better".
  dailyLogTailChars: number;
  coreFactsLimit: number;
  coreFactsMaxBytes: number;
  /** Byte cap for inline entity facts rendered in <known_entities>. */
  entityFactsMaxBytes: number;
}

export const DEFAULT_MEMORY_CONFIG: MemoryConfig = {
  chunkTokens: 400,
  chunkOverlap: 80,
  charsPerToken: 4,

  maxResults: 6,
  minScore: 0.35,
  candidateMultiplier: 8,
  snippetMaxChars: 700,

  vectorWeight: 0.7,
  textWeight: 0.3,

  temporalDecayEnabled: true,
  temporalHalfLifeDays: 30,

  mmrEnabled: true,
  mmrLambda: 0.7,

  embeddingCacheMaxEntries: 50_000,

  retryMaxAttempts: 3,
  retryBaseDelayMs: 500,
  retryMaxDelayMs: 8_000,

  sessionDeltaBytes: 100_000,
  sessionDeltaMessages: 50,

  dailyLogTailChars: 1500,
  coreFactsLimit: 60,
  coreFactsMaxBytes: 3000,
  entityFactsMaxBytes: 1500,
};

// ── Search / chunk types ──

/**
 * Canonical source values written to chunks.source. Replaces the old
 * "memory"/"sessions"/"entities" trio with a finer split so search filters
 * can target one store at a time.
 *
 *   entity          — bank/entities/<slug>.md
 *   daily-log       — YYYY-MM-DD.md
 *   mind            — LEGACY: MIND.md (retired May 2026 — value kept for
 *                     read-back of chunks indexed before the retirement;
 *                     no new chunks should be created with this source)
 *   session-summary — session-summaries/<id>.md
 *   session         — raw session JSON (~/.lax/sessions/<id>.json)
 *   personality     — USER.md / HEART.md / other memory-root files
 *   import          — ChatGPT / Claude / Slack imports
 *   project-doc     — a document in a project's folder, at the virtual
 *                     path project/<projectId>/<relative path>
 *   inbox           — what LAX told the user outside a chat (an inbox item:
 *                     the mail watcher's alerts and digest, a job's result),
 *                     at the virtual path inbox/<item id> (inbox-recall.ts)
 */
export type CanonicalSource =
  | "entity"
  | "daily-log"
  | "mind"
  | "session-summary"
  | "session"
  | "personality"
  | "import"
  | "project-doc"
  | "inbox";

export const CANONICAL_SOURCES: readonly CanonicalSource[] = [
  "entity", "daily-log", "mind", "session-summary",
  "session", "personality", "import", "project-doc", "inbox",
] as const;

/**
 * Memory scope classification. Profile-
 * scope content describes the user as a stable entity and is safe to surface
 * in any session. Session-scope content is bound to a specific conversation
 * and must NOT auto-leak across sessions — only via the explicit
 * `search_past_sessions` tool. Project-scope content belongs to one project
 * and surfaces only in a search made for that project, cross-session or not.
 */
export type MemoryScope = "profile" | "session" | "project";

const SOURCE_SCOPE: Record<CanonicalSource, MemoryScope> = {
  "entity": "profile",
  // daily-log is date-keyed, not session-keyed — across-session conversation
  // transcripts get aggregated into one file per day. The buildContextBlock
  // path now filters today's daily log to current-session lines only via
  // [sessionId] tagging, but at the SEARCH layer we treat it as session-
  // scope so cross-session retrieval still requires explicit opt-in.
  "daily-log": "session",
  "mind": "profile",
  "personality": "profile",
  "import": "profile",
  "session-summary": "session",
  "session": "session",
  "project-doc": "project",
  // Like a chat: it reaches another chat only through cross-session recall.
  "inbox": "session",
};

export function scopeOf(source: CanonicalSource): MemoryScope {
  return SOURCE_SCOPE[source];
}

export const PROFILE_SOURCES: readonly CanonicalSource[] = (Object.entries(SOURCE_SCOPE)
  .filter(([, s]) => s === "profile")
  .map(([k]) => k) as CanonicalSource[]);

export const SESSION_SOURCES: readonly CanonicalSource[] = (Object.entries(SOURCE_SCOPE)
  .filter(([, s]) => s === "session")
  .map(([k]) => k) as CanonicalSource[]);

export interface MemorySearchResult {
  path: string;
  startLine: number;
  endLine: number;
  score: number;
  snippet: string;
  /** Present when the snippet is an excerpt: which characters of the chunk it
   *  shows. A consumer must say the hit was cut, never present it as whole. */
  snippetWindow?: { start: number; end: number; total: number };
  /** Present when the chunk records a conversation: an excerpt of only what
   *  the user said in it ("" when they said nothing there). Auto-recall shows
   *  this instead of the snippet (retrieval-format.ts userWordsOf). */
  userSaid?: string;
  /** What someone other than the user, the app itself or another person, wrote
   *  in the user's place there, saying so (message-sender.ts). */
  othersSaid?: string;
  source: CanonicalSource;
  entities?: string[];
  kind?: FactKind;
  metadata?: ChunkMetadata;
  /** Normalized provenance for model- and UI-facing retrieval results. */
  provenance?: MemoryProvenance;
  /**
   * Epoch-ms of the chunk's `updated_at` — the age of the oldest content THIS
   * snippet still holds (chunk-clock.ts). The staleness signal for prompt formatting (relative age +
   * stale caveat). Deliberately NOT the source file's mtime: nightly
   * consolidation appends bump the whole file's mtime while old facts in it
   * stay old, and virtual paths (session-live/…, import/…) have no file at
   * all. Not when the snippet last changed: that is `changed_at`.
   */
  updatedAt?: number;
}

export type ChunkSourceType =
  | "agent-x-session"
  | "chatgpt-import"
  | "claude-import"
  | "codex-import"
  | "slack-import"
  | "memory-file"
  | "entity-page"
  | "project-file"
  | "inbox-item"
  | "import";

export type MemoryTrustStatus = "trusted" | "untrusted" | "mixed" | "unknown";
export type MemoryTaintStatus = "clean" | "tainted" | "unknown";

export interface MemoryProvenance {
  source: string;
  source_type: string;
  session_id?: string;
  date?: string;
  /** When this was said, for display (describeWhen): the exchange's exact
   *  local time, or its chat's start date marked as such. */
  when?: string;
  /** The messages a session hit holds — what a read-more asks for. */
  message_ids?: string[];
  trust_status: MemoryTrustStatus;
  taint_status: MemoryTaintStatus;
  label: string;
}

/** What a user-role message holds that its owner did not write (message-sender.ts). */
export interface MessageSender {
  /** Who wrote what is neither the owner's nor pasted; absent when there is no such
   *  part. `button`: the user chose it with a button whose words the page wrote. */
  by?: "app" | "button" | "other";
  /** How long the message is, which may itself hold a line that looks like a reply's start. */
  chars: number;
  /** Where the owner's own words stand in the message: [start, end) in order.
   *  Absent when none of it is theirs. */
  own?: Array<[number, number]>;
  /** Where what they pasted stands, the same way. */
  pasted?: Array<[number, number]>;
}

export interface ChunkMetadata {
  project?: string;
  topic?: string;
  date?: string;
  /** A session chunk's provenance, copied from its messages' rows
   *  (session-message-provenance): the ids of the messages it holds, and the
   *  exact time the user message was said. `date` is that time's day. */
  message_ids?: string[];
  datetime?: string;
  /** `date` is the session's start, not when this exchange happened: the
   *  message's own time is not known. */
  date_approx?: true;
  /** The message that opens this exchange is not, or not all, the user's. */
  sender?: MessageSender;
  source_type?: ChunkSourceType;
  session_id?: string;
  /** A project document's real file, the path a read of the whole document
   *  opens (the chunk's own path is the virtual project/<id>/… one). */
  file_path?: string;
  trust_status?: MemoryTrustStatus;
  taint_status?: MemoryTaintStatus;
  provenance_label?: string;
}

export interface Chunk {
  id?: number;
  path: string;
  source: string;
  startLine: number;
  endLine: number;
  text: string;
  hash: string;
  embedding?: number[];
  metadata?: ChunkMetadata;
  /** Epoch-ms `updated_at` from the chunks table (see MemorySearchResult.updatedAt). */
  updatedAt?: number;
}

export interface FileRecord {
  path: string;
  source: string;
  hash: string;
  mtime: number;
  size: number;
}

export interface EmbeddingProvider {
  name: string;
  model: string;
  embed(text: string): Promise<number[]>;
  embedBatch(texts: string[]): Promise<number[][]>;
  dimensions: number;
  /**
   * Subscribe to "this provider can serve vectors again". Fires once per
   * transition INTO healthy — after a conviction, or on the first successful
   * probe when health was still unknown at subscribe time — never on a
   * recheck that merely reconfirms a healthy server. One subscriber slot; the
   * returned disposer detaches it. Optional: only providers with a backing
   * service that can be DOWN (Ollama) implement it. Chunks indexed while it
   * was down carry no vector, and the index re-embeds them on this signal
   * (index-core-reembed.ts) instead of waiting for the next boot.
   */
  onRecovered?(listener: () => void): () => void;
  /**
   * True when the provider runs on this machine (the built-in embedder, or
   * Ollama at a loopback address), so text given to it never leaves the box.
   * Absent reads as off-box. Decides whether project documents are embedded
   * (embedding-reach.ts).
   */
  readonly onBox?: boolean;
}

// ── Facts / entities types ──

export type FactKind = "world" | "experience" | "opinion" | "observation";

export interface RetainedFact {
  id?: number;
  kind: FactKind;
  content: string;
  entities: string[];
  confidence: number;
  evidenceFor: string[];
  evidenceAgainst: string[];
  sourceFile: string;
  /** The source its label is read from, when `sourceFile` only says it is protected as
   *  the user's (fact-provenance-label.ts FactSource, schema v25). */
  labelSource?: string | null;
  sourceLine: number;
  /** WRITE time — when this fact was indexed, not when the thing happened. */
  timestamp: number;
  /** Said again after others by a model's reading alone: when it was last proven to be said.
   *  Nothing of the user's from after that is ended for it (orderProvenAt, schema v26). */
  orderProvenAt?: number | null;
  /** When the user last said it word for word: when that message arrived. Null where none is
   *  on record, as for a fact in other words of theirs, a model's and one saved before this
   *  was kept. The proof some ends wait for (fact-standoffs.ts, schema v27). */
  provenAt?: number | null;
  lastUpdated: number;
  /**
   * EVENT time — when the thing this fact describes actually happened, epoch ms.
   * Derived from the source chunk's provenance at extraction (extract.ts).
   *
   * Separate from `timestamp` because they diverge by however long memory took
   * to get around to writing: a conversation on the 22nd consolidated on the
   * 23rd has timestamp=23rd, occurredAt=22nd. Rendering `timestamp` as the
   * event date is what told the agent a day-old conversation happened "today"
   * (2026-09-22 live case).
   *
   * null/undefined = genuinely unknown, which is the honest state for every
   * fact retained before this field existed and for any source that carries no
   * date. Renderers must say "unknown", never fall back to `timestamp`.
   */
  occurredAt?: number | null;
  // Bi-temporal validity (Zep-style). Facts with valid_to != null are superseded.
  validFrom?: number;
  validTo?: number | null;
  invalidatedBy?: number | null;
  invalidationReason?: string | null;
  /** Promotion origin at write time; null = written before schema v12 (unknown). */
  provenance?: MemoryContentOrigin | null;
  /** The user message this fact was saved while answering (schema v19). */
  sourceMessageId?: string | null;
  /** The user's own words this fact rests on, found in what they typed or said that
   *  turn, on one line (stored-user-quote.ts, schema v24). Null: none
   *  was found, or the fact is older. Shown through quotesWithin only. */
  userQuote?: string | null;
  /** The quote was spoken: speech-to-text heard it, so words in it may be misheard. */
  userQuoteHeard?: boolean;
}

export interface EntityPage {
  slug: string;
  displayName: string;
  summary: string;
  facts: RetainedFact[];
  lastReflected: number;
}
