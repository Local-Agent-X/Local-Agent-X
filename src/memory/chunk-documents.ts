/**
 * How each kind of memory is cut into search chunks. One function per shape,
 * one shape per kind, whoever asks: the write-through indexers, the sync pass
 * and the one-off re-cut all come here, so a file has one set of chunks.
 * Until 2026-12 the sync pass cut every file into 1600-character windows while
 * the write-through path cut the same file into sections of up to 3200.
 *
 * | Kind | Cut | Why |
 * |---|---|---|
 * | entity, daily-log, session-summary, personality, mind | sections | Written by headings, one fact or entry per line, and recall's age and excerpt read a chunk as a page of such lines. A section keeps each fact with its heading; windows lost the heading of 15 to 39 facts in 100, opened mid-line and stored a fifth of the text twice. |
 * | project-doc, inbox | windows | The user's own prose or a mail digest, with no heading structure to rely on; the overlap keeps a sentence that crosses a cut findable. Written by one path only, so re-cutting them would re-embed for nothing. |
 * | session, import | exchanges (chunking.ts chunkConversationPairs) | A question and its answer; the same-turn text recall shows (retrieval-format.ts userWordsOf) depends on it. |
 *
 * A section longer than the window size is cut between lines, each later piece
 * repeating the section's heading. The size is the config's window (1600), not
 * the 3200 sections had: the Ollama embedder reads the first 2000 characters
 * of a text, so the end of a longer chunk was missing from vector search.
 * chunk-documents.bench.test.ts holds the measurements.
 */
import type { CanonicalSource, Chunk, ChunkMetadata } from "./types.js";
import { basename } from "node:path";
import { chunkText } from "./chunking.js";
import { extractDateFromPath } from "./index-files.js";
import { withChunkProvenance } from "./search-helpers.js";
import { sha256 } from "./utils.js";

export interface ChunkLimits {
  maxChunkChars: number;
  overlapChars: number;
}

/** Kinds cut from a document's text; conversations are cut by exchange. */
export type DocumentSource = Exclude<CanonicalSource, "session" | "import">;

const DOCUMENT_CUT: Record<DocumentSource, "sections" | "windows"> = {
  entity: "sections",
  "daily-log": "sections",
  "session-summary": "sections",
  personality: "sections",
  mind: "sections",
  "project-doc": "windows",
  inbox: "windows",
};

export const HEADING_LINE = /^#{1,6}\s/;

/** The chunks of one document's text. */
export function chunkDocument(
  source: DocumentSource, path: string, text: string, limits: ChunkLimits, metadata: ChunkMetadata,
): Chunk[] {
  return DOCUMENT_CUT[source] === "sections"
    ? chunkSections(text, path, source, limits.maxChunkChars, metadata)
    : chunkText(text, path, source, limits.maxChunkChars, limits.overlapChars, metadata) as Chunk[];
}

/** The chunks of a Markdown file in the memory folder, with what its path says
 *  about it: the day it is named for, the chat a summary belongs to. */
export function chunkMemoryFile(source: DocumentSource, path: string, text: string, limits: ChunkLimits): Chunk[] {
  const metadata = withChunkProvenance(source, {
    date: extractDateFromPath(path),
    ...(source === "session-summary" ? { session_id: basename(path, ".md") } : {}),
  });
  return chunkDocument(source, path, text, limits, metadata);
}

interface Section { startLine: number; lines: string[] }

function splitAtHeadings(text: string): Section[] {
  const sections: Section[] = [];
  text.split("\n").forEach((line, i) => {
    const open = sections[sections.length - 1];
    if (!open || HEADING_LINE.test(line)) sections.push({ startLine: i + 1, lines: [line] });
    else open.lines.push(line);
  });
  return sections;
}

function chunkSections(text: string, path: string, source: string, maxChars: number, metadata: ChunkMetadata): Chunk[] {
  const chunks: Chunk[] = [];
  const add = (startLine: number, endLine: number, raw: string) => {
    const body = raw.trim();
    if (body) chunks.push({ path, source, startLine, endLine, text: body, hash: sha256(body), metadata });
  };
  for (const { startLine, lines } of splitAtHeadings(text)) {
    const whole = lines.join("\n");
    const endLine = startLine + lines.length - 1;
    if (whole.trim().length <= maxChars) { add(startLine, endLine, whole); continue; }
    const heading = HEADING_LINE.test(lines[0]) ? lines[0] : "";
    for (const piece of chunkText(whole, path, source, maxChars, 0)) {
      const from = startLine + piece.startLine - 1;
      add(from, startLine + piece.endLine - 1, heading && piece.startLine > 1 ? `${heading}\n${piece.text}` : piece.text);
    }
  }
  return chunks;
}
