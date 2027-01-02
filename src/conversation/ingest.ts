/**
 * Universal Conversation Ingest Pipeline
 *
 * Ingests chat exports from any supported format into the memory system.
 * Incremental: skips already-ingested conversations.
 * Auto-detects format per file.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, extname, basename } from "node:path";
import { parseExportFile, detectFormat, type ParsedConversation } from "./parsers.js";
import { chunkConversationPairs } from "../memory/chunking.js";
import { importConversationPath } from "../memory/import-recall.js";
import type { ChunkMetadata } from "../memory/index.js";

import { createLogger } from "../logger.js";
const logger = createLogger("conversation-ingest");

// ── Types ──

export interface IngestProgress {
  totalFiles: number;
  currentFile: string;
  totalConversations: number;
  processed: number;
  skipped: number;
  chunksCreated: number;
  errors: number;
}

export type ProgressCallback = (progress: IngestProgress) => void;

export interface IngestResult {
  totalConversations: number;
  processed: number;
  skipped: number;
  chunksCreated: number;
  errors: number;
  formats: Record<string, number>;
}

// ── File scanning ──

const SUPPORTED_EXTENSIONS = new Set([".json", ".jsonl", ".txt", ".md", ".sqlite", ".sqlite3", ".db"]);
const SQLITE_EXTENSIONS = new Set([".sqlite", ".sqlite3", ".db"]);
const MAX_FILE_SIZE = 500 * 1024 * 1024; // 500MB safety limit

function scanExportFiles(dirPath: string): string[] {
  if (!existsSync(dirPath)) return [];
  const stat = statSync(dirPath);
  if (!stat.isDirectory()) return SUPPORTED_EXTENSIONS.has(extname(dirPath).toLowerCase()) ? [dirPath] : [];

  const files: string[] = [];
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.isDirectory()) continue; // don't recurse — user points at a flat export dir
    if (entry.name.startsWith(".")) continue;
    const ext = extname(entry.name).toLowerCase();
    if (!SUPPORTED_EXTENSIONS.has(ext)) continue;
    const fullPath = join(dirPath, entry.name);
    try {
      const size = statSync(fullPath).size;
      if (size > MAX_FILE_SIZE) { logger.warn(`[ingest] Skipping ${entry.name}: too large (${Math.round(size / 1e6)}MB)`); continue; }
      if (size < 10) continue; // empty/trivial file
    } catch { continue; }
    files.push(fullPath);
  }
  return files.sort();
}

// ── Main ingest function ──

export async function ingestConversations(
  memory: any, // MemoryIndex — any to avoid circular import
  path: string,
  onProgress?: ProgressCallback,
): Promise<IngestResult> {
  const files = scanExportFiles(path);
  const result: IngestResult = { totalConversations: 0, processed: 0, skipped: 0, chunksCreated: 0, errors: 0, formats: {} };

  // Pre-count total conversations across all files for accurate progress.
  // SQLite is opened by path (binary); other formats parse string content.
  let globalTotal = 0;
  for (const filePath of files) {
    try {
      const ext = extname(filePath).toLowerCase();
      if (SQLITE_EXTENSIONS.has(ext)) {
        const { parseSQLiteFile } = await import("./parsers-sqlite.js");
        globalTotal += parseSQLiteFile(filePath).length;
      } else {
        const content = readFileSync(filePath, "utf-8");
        const parsed = parseExportFile(content, ext);
        globalTotal += parsed.length;
      }
    } catch { /* skip unreadable files */ }
  }

  const progress: IngestProgress = { totalFiles: files.length, currentFile: "", totalConversations: globalTotal, processed: 0, skipped: 0, chunksCreated: 0, errors: 0 };
  onProgress?.(progress);

  for (const filePath of files) {
    progress.currentFile = basename(filePath);

    try {
      const fileResult = await ingestSingleFile(memory, filePath, onProgress ? (p) => {
        progress.processed = result.processed + p.processed;
        progress.skipped = result.skipped + p.skipped;
        progress.chunksCreated = result.chunksCreated + p.chunksCreated;
        progress.errors = result.errors + p.errors;
        onProgress(progress);
      } : undefined);

      result.totalConversations += fileResult.totalConversations;
      result.processed += fileResult.processed;
      result.skipped += fileResult.skipped;
      result.chunksCreated += fileResult.chunksCreated;
      result.errors += fileResult.errors;
      for (const [fmt, count] of Object.entries(fileResult.formats)) {
        result.formats[fmt] = (result.formats[fmt] || 0) + count;
      }
    } catch (e) {
      logger.error(`[ingest] Failed to process ${basename(filePath)}:`, (e as Error).message);
      result.errors++;
    }
  }

  extractFactsInBackground(memory, result.chunksCreated);
  return result;
}

/**
 * Ingest conversations a caller already holds parsed (another agent's data
 * folder, read by its own layout) through the same index, "already imported"
 * skip and fact extraction a file import gets.
 */
export async function ingestParsedConversations(
  memory: any, // MemoryIndex — any to avoid circular import
  conversations: ParsedConversation[],
  onProgress?: ProgressCallback,
): Promise<IngestResult> {
  const result = await indexConversations(memory, conversations, "", onProgress);
  extractFactsInBackground(memory, result.chunksCreated);
  return result;
}

// After ingest: extract durable facts (surgeries, launches, moves, preferences)
// from the imported chunks into the facts table. Fire-and-forget so the
// ingest call returns immediately — extraction runs async and logs progress.
// With no provider to ask, they are owed and extracted once one is connected
// (server/background-jobs/waiting-work-job.ts).
function extractFactsInBackground(memory: any, chunksCreated: number): void {
  if (chunksCreated <= 0) return;
  void extractImportedFacts(memory);
}

let isExtracting = false;
let moreArrived = false;

export async function extractImportedFacts(memory: any): Promise<void> {
  const { resolveProviderContext } = await import("../providers/resolve-provider-context.js");
  const { setImportedFactsOwed } = await import("../providers/waiting-work.js");
  setImportedFactsOwed(true);
  // One pass at a time: an import that lands during one is still owed after it.
  if (isExtracting) { moreArrived = true; return; }
  if (await resolveProviderContext() === null) { logger.warn("[ingest] No AI provider to extract facts with; waiting for one"); return; }
  logger.info("[ingest] Extracting facts from imported conversations (365-day lookback)...");
  isExtracting = true;
  moreArrived = false;
  try {
    const { runExtraction } = await import("../memory/extract.js");
    const t0 = Date.now();
    const summary = await runExtraction(memory, {
      lookbackHours: 365 * 24, // full year — covers typical ChatGPT history exports
      maxSessions: 500,        // cap per-run cost
      maxChunksPerSession: 50,
    });
    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
    const ops = summary.operations;
    logger.info(`[ingest] Extraction done in ${elapsed}s — sessions=${summary.sessionsAnalyzed} facts=${summary.factsExtracted} add=${ops.add} update=${ops.update} delete=${ops.delete} noop=${ops.noop}`);
  } catch (e) {
    logger.warn(`[ingest] Background extraction failed: ${(e as Error).message}`);
  } finally {
    isExtracting = false;
  }
  // Signed out part way: the rest is still owed.
  if (!moreArrived && await resolveProviderContext() !== null) setImportedFactsOwed(false);
}

// ── Single file ingest ──

async function ingestSingleFile(
  memory: any,
  filePath: string,
  onProgress?: ProgressCallback,
): Promise<IngestResult> {
  const result: IngestResult = { totalConversations: 0, processed: 0, skipped: 0, chunksCreated: 0, errors: 0, formats: {} };

  const ext = extname(filePath).toLowerCase();

  let conversations: ParsedConversation[];
  if (SQLITE_EXTENSIONS.has(ext)) {
    try {
      const { parseSQLiteFile } = await import("./parsers-sqlite.js");
      conversations = parseSQLiteFile(filePath);
    } catch (e) {
      logger.error(`[ingest] SQLite parse error in ${basename(filePath)}:`, (e as Error).message);
      result.errors++;
      return result;
    }
    if (conversations.length === 0) {
      logger.warn(`[ingest] No memory-shaped tables in ${basename(filePath)}`);
      return result;
    }
  } else {
    const content = readFileSync(filePath, "utf-8");
    const format = detectFormat(content, ext);
    if (format === "unknown") {
      // A non-conversation file in a mixed export dir (README.md, notes.txt,
      // LICENSE) is EXPECTED — skip it quietly and COUNT it so the result is
      // honest about what was left out, instead of dropping it silently and
      // warn-spamming the log (the 2026-06-27 ingest hit this on README.md). A
      // structured .json/.jsonl that fails detection is more likely a real
      // problem, so that one still logs at warn.
      if (ext === ".md" || ext === ".txt") {
        logger.debug(`[ingest] Skipping non-conversation file: ${basename(filePath)}`);
      } else {
        logger.warn(`[ingest] Unrecognized ${ext} format, skipping: ${basename(filePath)}`);
      }
      result.skipped++;
      return result;
    }
    try {
      conversations = parseExportFile(content, ext);
    } catch (e) {
      logger.error(`[ingest] Parse error in ${basename(filePath)}:`, (e as Error).message);
      result.errors++;
      return result;
    }
  }

  return indexConversations(memory, conversations, basename(filePath), onProgress);
}

// ── Index parsed conversations ──

async function indexConversations(
  memory: any,
  conversations: ParsedConversation[],
  currentFile: string,
  onProgress?: ProgressCallback,
): Promise<IngestResult> {
  const result: IngestResult = { totalConversations: conversations.length, processed: 0, skipped: 0, chunksCreated: 0, errors: 0, formats: {} };
  const progress: IngestProgress = { totalFiles: 1, currentFile, totalConversations: conversations.length, processed: 0, skipped: 0, chunksCreated: 0, errors: 0 };

  for (const convo of conversations) {
    try {
      // Skip already-ingested conversations
      if (memory.isConversationIngested(convo.id, convo.messages.length)) {
        result.skipped++;
        progress.skipped++;
        onProgress?.(progress);
        continue;
      }

      if (convo.messages.length < 1) {
        result.skipped++;
        progress.skipped++;
        continue;
      }

      // Build metadata
      const metadata: ChunkMetadata = {
        source_type: "import",
        session_id: convo.id,
        date: convo.createTime ? new Date(convo.createTime).toISOString().split("T")[0] : undefined,
      };

      // Chunk as conversation pairs
      const virtualPath = importConversationPath(convo.source, convo.id);
      const chunks = chunkConversationPairs(convo.messages, virtualPath, "import", metadata);

      if (chunks.length === 0) {
        result.skipped++;
        continue;
      }

      // Index chunks through the memory system
      logger.info(`[ingest] Indexing ${chunks.length} chunks for ${convo.id.slice(0, 8)}...`);
      await memory.indexChunks(chunks, virtualPath, "import");
      logger.info(`[ingest] Indexed ${chunks.length} chunks for ${convo.id.slice(0, 8)}.`);

      // Mark as ingested
      memory.markConversationIngested(convo.id, convo.title, convo.createTime || 0, convo.messages.length, convo.source);

      result.processed++;
      result.chunksCreated += chunks.length;
      result.formats[convo.source] = (result.formats[convo.source] || 0) + 1;
      progress.processed++;
      progress.chunksCreated += chunks.length;
      onProgress?.(progress);

    } catch (e) {
      logger.error(`[ingest] Error ingesting conversation ${convo.id}:`, (e as Error).message);
      result.errors++;
      progress.errors++;
    }
  }

  return result;
}
