/**
 * Memory Extract — Letta-style fact extraction from raw chunks.
 *
 * Pulls recent chunks, asks an LLM to extract key facts / patterns / resolved
 * decisions, and writes them through retainSmart — which runs the Mem0-style
 * resolver, so duplicates become NOOPs and contradictions become UPDATEs
 * automatically. Triggered after history imports and on demand via the
 * memory_consolidate tool; not currently on a schedule.
 *
 * Design principles:
 *   - Reuses the resolver + bi-temporal machinery from memory-resolver.ts and memory.ts
 *   - Groups chunks by session/path so each LLM call sees coherent context
 *   - Cheap: one LLM call per session (not per chunk), short output, temp 0
 *   - Non-destructive: only writes new facts, never modifies chunks
 *   - Transparent: returns a per-run summary the user can inspect
 */
import type { MemoryIndex } from "./index.js";
import { dispatch } from "../llm-dispatch.js";
import { guardedRewrite } from "../context-manager/llm-rewrite-guard.js";
import { runMemoryGate } from "./write-safely.js";
import { createImportedMemoryContext, createInternalMemoryContext } from "./promotion-gate.js";
import { IMPORTED_FACT_SOURCE_PREFIX } from "./fact-provenance-label.js";
import { senderInMetadata } from "./message-sender.js";
import { withSenderShown } from "./retrieval-format.js";
import { runForSession } from "../session/private-session.js";

export interface ExtractionOptions {
  lookbackHours?: number;       // default 24
  maxChunksPerSession?: number; // default 50 (cap per LLM call to stay under context)
  maxSessions?: number;         // default 20 (cost cap — skip noisy days)
  provider?: "ollama" | "anthropic" | "openai" | "auto";
  model?: string;
  dryRun?: boolean;             // if true, extract but don't write
}

export interface ExtractionResult {
  startedAt: number;
  finishedAt: number;
  lookbackHours: number;
  sessionsAnalyzed: number;
  chunksAnalyzed: number;
  factsExtracted: number;
  operations: { add: number; update: number; delete: number; noop: number };
  errors: string[];
  decisions: Array<{ session: string; op: string; targetId?: number; reason: string; content: string }>;
}

interface ChunkRow {
  id: number;
  path: string;
  source: string;
  text: string;
  metadata: string | null;
  session_id: string | null;
}

/**
 * WHEN the material these facts came from actually happened, epoch ms.
 *
 * Consolidation runs whenever it runs — often a day or more after the
 * conversation — so Date.now() at write time is not the event time, and using
 * it is what made a chat from the 22nd read as having happened on the 23rd.
 *
 * Preference order is deliberate. `metadata.date` is the chunk's own recorded
 * date (session and daily-log chunks carry it; it is the same field
 * search_past_sessions renders), so it is the closest thing to ground truth.
 * A page of notes or an entity page carries none, and then the date is unknown:
 * the chunk's `updated_at` is the age of its OLDEST line (chunk-clock.ts) and
 * would put a fact added today to an old page 90 days back, and its `changed_at`
 * is only when it was written down.
 *
 * Returns null when NOTHING carries a date. Null is a real answer here: the
 * renderer prints "date unknown" rather than inventing one, which is the whole
 * point of separating this from the write timestamp.
 *
 * Uses the EARLIEST date across the chunks — a fact extracted from a span is
 * attributed to when that span started, not to whichever chunk happened to be
 * written last.
 */
function occurredAtFromChunks(chunks: ChunkRow[]): number | null {
  let earliest: number | null = null;
  for (const chunk of chunks) {
    let when: number | null = null;
    if (chunk.metadata) {
      try {
        const meta = JSON.parse(chunk.metadata) as { date?: unknown };
        if (typeof meta.date === "string" && meta.date.trim()) {
          const parsed = Date.parse(meta.date);
          if (Number.isFinite(parsed)) when = parsed;
        }
      } catch { /* unparseable metadata is not a date */ }
    }
    if (when !== null && (earliest === null || when < earliest)) earliest = when;
  }
  return earliest;
}

function hasImportedOrUntrustedLineage(chunk: ChunkRow): boolean {
  if (chunk.source === "import" || chunk.path.startsWith("import/")) return true;
  if (!chunk.metadata) return false;
  try {
    const metadata = JSON.parse(chunk.metadata) as Record<string, unknown>;
    return metadata.source_type === "import"
      || metadata.trust_status === "untrusted"
      || metadata.taint_status === "tainted";
  } catch {
    return true;
  }
}

/** Main entry point — extract facts from recent chunks into the MemoryIndex. */
export async function runExtraction(
  memory: MemoryIndex,
  opts: ExtractionOptions = {}
): Promise<ExtractionResult> {
  const startedAt = Date.now();
  const lookbackHours = opts.lookbackHours ?? 24;
  const maxChunksPerSession = opts.maxChunksPerSession ?? 50;
  const maxSessions = opts.maxSessions ?? 20;
  const since = startedAt - lookbackHours * 3600_000;

  const result: ExtractionResult = {
    startedAt,
    finishedAt: 0,
    lookbackHours,
    sessionsAnalyzed: 0,
    chunksAnalyzed: 0,
    factsExtracted: 0,
    operations: { add: 0, update: 0, delete: 0, noop: 0 },
    errors: [],
    decisions: [],
  };

  // Fetch chunks from the lookback window, grouped by session path
  const rows = (memory as unknown as { db: { prepare: (sql: string) => { all: (...args: unknown[]) => unknown[] } } }).db
    .prepare(
      `SELECT id, path, source, text, metadata, session_id FROM chunks
       WHERE COALESCE(changed_at, updated_at) >= ?
       ORDER BY path, updated_at ASC`
    )
    .all(since) as ChunkRow[];

  if (rows.length === 0) {
    result.finishedAt = Date.now();
    return result;
  }

  // Group by session path
  const bySession = new Map<string, ChunkRow[]>();
  for (const r of rows) {
    let arr = bySession.get(r.path);
    if (!arr) { arr = []; bySession.set(r.path, arr); }
    arr.push(r);
  }

  // Cost cap: if too many sessions changed, skip (probably a bulk import, not normal use)
  const sessionPaths = [...bySession.keys()].slice(0, maxSessions);
  if (bySession.size > maxSessions) {
    result.errors.push(`Skipped ${bySession.size - maxSessions} sessions beyond maxSessions cap`);
  }

  for (const sessionPath of sessionPaths) {
    const chunks = bySession.get(sessionPath)!.slice(0, maxChunksPerSession);
    result.sessionsAnalyzed++;
    result.chunksAnalyzed += chunks.length;
    // A chat's transcript is read as that chat's work (session/private-session.ts).
    const chat = chunks[0].session_id ?? undefined;

    try {
      const extractedText = await runForSession(chat, () => extractFactsFromSession(sessionPath, chunks, opts));
      if (!extractedText) {
        // Every null response is a silent failure — log the first few so
        // the user knows something's wrong (e.g., Ollama unreachable,
        // API key rejected). Without this, 0-fact runs look successful.
        if (result.errors.length < 5) {
          result.errors.push(`${sessionPath}: LLM returned null (provider unreachable or returned empty)`);
        }
        continue;
      }

      if (opts.dryRun) {
        // In dry run, just count parse-able fact lines
        const lineCount = extractedText.split("\n").filter(l => l.trim().startsWith("- ")).length;
        result.factsExtracted += lineCount;
        continue;
      }

      // Ingest through retainSmart so the resolver deduplicates + updates
      const imported = chunks.some(hasImportedOrUntrustedLineage);
      const sourceFile = imported
        ? `${IMPORTED_FACT_SOURCE_PREFIX}${sessionPath}`
        : `consolidation:${sessionPath}`;
      // Consolidation reorganizes chunks that are already in the durable memory
      // index. Bind that handoff to this exact output, target, source, and
      // session; the gate sanitizes without consuming, then retainSmart consumes
      // the same one-use capability at the durable Facts DB boundary.
      const promotion = imported
        ? createImportedMemoryContext(extractedText, "memory:retain", sourceFile, sessionPath)
        : createInternalMemoryContext(extractedText, "memory:retain", sourceFile, sessionPath);
      const gated = runMemoryGate({
        content: extractedText,
        source: "tool",
        target: "memory:retain",
        promotion,
      });
      const { facts, decisions } = await runForSession(chat, () => memory.retainSmart(gated, sourceFile, 0, {
        resolverOpts: { provider: opts.provider, model: opts.model },
        promotion,
        occurredAt: occurredAtFromChunks(chunks),
      }));

      result.factsExtracted += facts.length;
      for (const d of decisions) {
        const opKey = d.op.toLowerCase() as keyof typeof result.operations;
        if (opKey in result.operations) result.operations[opKey]++;
        result.decisions.push({
          session: sessionPath,
          op: d.op,
          targetId: d.targetId,
          reason: d.reason,
          content: d.content.slice(0, 120),
        });
      }
    } catch (e) {
      result.errors.push(`${sessionPath}: ${(e as Error).message}`);
    }
  }

  result.finishedAt = Date.now();
  return result;
}

/**
 * Ask LLM to extract salient facts from a session's chunks.
 * Returns text in the `- W/O/E/S @entity: content` format that retainSmart consumes.
 */
async function extractFactsFromSession(
  sessionPath: string,
  chunks: ChunkRow[],
  opts: ExtractionOptions
): Promise<string | null> {
  const transcript = chunks.map(c => withSenderShown(c.text, senderInMetadata(c.metadata))).join("\n---\n").slice(0, 8000); // cap context
  const prompt = buildExtractionPrompt(sessionPath, transcript);

  // Runs on the user's configured provider, resolved store-aware by dispatch,
  // with a cheap non-reasoning model floor per provider. It used to reject
  // Anthropic OAuth ("a CLI subscription can't serve sequential bulk calls"),
  // which stopped being true when subscription auth moved to direct HTTP — and
  // since the subscription entry stopped falling back to an API key
  // (24b28575) the rejection made this a silent no-op for every subscription
  // user: no session facts were ever extracted, so a new chat did not know
  // what the last one built (2026-09-27). The batch is small (a handful of
  // Haiku calls a day) and the subscription serves it fine.
  //
  // guardedRewrite screens the output for degenerate/looping generations
  // before they reach retainSmart (durable fact writes). The default
  // detector thresholds were calibrated 2026-07-13 against this lane's
  // legitimately repetitive-ish bullet lists: realistic 3-30 fact bullets
  // sharing "- W @user " prefixes measure gzip ratios 0.455-0.664 (floor
  // 0.10, >4.5x margin) and duplicate-substantial-line ratios of 0.000
  // (threshold 0.40), while a genuine 20x repeated-bullet loop measures
  // dup ratio 1.0 / gzip 0.077 and is flagged. Defaults are safely
  // permissive for this lane — no custom validate() needed. A null return
  // (transport failure, or still degenerate after the retry) flows into
  // the caller's existing "LLM returned null" path: logged, no writes.
  return guardedRewrite(
    (_attempt, feedback) =>
      dispatch({
        prompt: feedback
          ? `${prompt}\n\nYour previous attempt was rejected: ${feedback}. Output only the corrected fact list, one fact per line, with no repetition.`
          : prompt,
        provider: opts.provider,
        // No hardcoded fallback: an id that isn't installed 404s. Undefined
        // lets llm-dispatch pick a model this box actually has, like the
        // sibling *Model fields already do.
        ollamaModel: opts.model,
        anthropicModel: opts.model,
        openaiModel: opts.model,
        temperature: 0,
        maxTokens: 500,
        timeoutMs: 60_000,
        rejectOAuth: false,
      }),
    { maxAttempts: 2 },
  );
}

function buildExtractionPrompt(sessionPath: string, transcript: string): string {
  return `You are a memory-consolidation assistant. Extract 3-8 durable facts from the session below.

Facts should be:
- DURABLE — still true or relevant weeks from now (not "user is asking about X right now")
- SPECIFIC — names, places, decisions, preferences, outcomes
- ONE IDEA each — don't pack multiple facts into one line
- ATTRIBUTED — tag the main person with @name when clear (default to @user for the user)

Output format (one fact per line, exactly this syntax):
- <KIND> @<entity> <content>

KIND is one of:
  W = world fact (objective, verifiable about the user or their domain)
  O = opinion / preference
  E = experience (life event — births, deaths, moves, milestones, completed actions, plans they're actively pursuing)
  S = observation (behaviors, patterns, recurring notes — things that describe how they operate, not events that happened)

Examples:
- W @user switched crypto exchanges from Coinbase to Kraken
- O @user prefers bash over Python for scripting
- E @user shipped side project v2 last Thursday
- S @user writes commit messages in past tense

Skip:
- Information that's only meaningful in the current conversation
- Meta-commentary ("we discussed X")
- Duplicate information

SESSION (${sessionPath}):
${transcript}

Facts (output only the list, nothing else):`;
}
