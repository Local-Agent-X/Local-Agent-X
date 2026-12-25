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
 * A section starts at a heading; a "# comment" inside a fenced code block is not
 * one. A section longer than the window size is cut between lines, each later
 * piece repeating the section's heading, and a line too long for a piece is cut
 * between words, so no piece is ever longer than the window. The size is the
 * config's window (1600), not the 3200 sections had: the Ollama embedder reads
 * the first 2000 characters of a text, so the end of a longer chunk was missing
 * from vector search.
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

const HEADING_LINE = /^#{1,6}\s/;

/** Longest heading a later piece of its section repeats. */
const REPEATED_HEADING_CHARS = 200;
/** Longest run of one line in a piece: two of them and a repeated heading fit
 *  the default window. */
const LINE_PART_CHARS = 690;

/** Whether this kind is cut into overlapping windows, which can open mid-line. */
export function isWindowCut(source: string): boolean {
  return DOCUMENT_CUT[source as DocumentSource] === "windows";
}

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

/** Which of these lines are headings. A fenced code block (``` or ~~~) is
 *  content; a fence that is never closed fences nothing, or one stray mark would
 *  swallow every heading after it. */
export function headingRows(lines: readonly string[]): boolean[] {
  const headings = lines.map((line) => HEADING_LINE.test(line));
  /** Per fence mark, the shortest opening known to have no close after it. */
  const unclosed = new Map<string, number>();
  for (let i = 0; i < lines.length; i++) {
    const fence = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/.exec(lines[i])?.[1];
    if (!fence || fence.length >= (unclosed.get(fence[0]) ?? Infinity)) continue;
    const closes = new RegExp(`^ {0,3}\\${fence[0]}{${fence.length},}\\s*$`);
    let end = i + 1;
    while (end < lines.length && !closes.test(lines[end])) end++;
    if (end === lines.length) { unclosed.set(fence[0], fence.length); continue; }
    headings.fill(false, i, end + 1);
    i = end;
  }
  return headings;
}

/** A line as it goes into pieces: whole, or cut between words from its own start,
 *  so its parts do not depend on what stands above it. Never inside a character. */
export function longLineParts(line: string, maxChars = LINE_PART_CHARS): string[] {
  const parts: string[] = [];
  let rest = line;
  while (rest.length > maxChars) {
    let at = maxChars;
    while (at > maxChars / 2 && !/\s/.test(rest[at])) at--;
    if (at <= maxChars / 2) {
      at = maxChars;
      if (/[\uD800-\uDBFF]/.test(rest[at - 1]) && /[\uDC00-\uDFFF]/.test(rest[at])) at--;
    }
    parts.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

interface Row { line: number; text: string }

function splitAtHeadings(text: string): Row[][] {
  const lines = text.split("\n");
  const headings = headingRows(lines);
  const sections: Row[][] = [];
  lines.forEach((line, i) => {
    if (sections.length === 0 || headings[i]) sections.push([]);
    sections[sections.length - 1].push({ line: i + 1, text: line });
  });
  return sections;
}

function chunkSections(text: string, path: string, source: string, maxChars: number, metadata: ChunkMetadata): Chunk[] {
  const chunks: Chunk[] = [];
  const add = (rows: readonly Row[], heading = "") => {
    const body = rows.map((r) => r.text).join("\n").trim();
    if (!body) return;
    const whole = heading ? `${heading}\n${body}` : body;
    chunks.push({ path, source, startLine: rows[0].line, endLine: rows[rows.length - 1].line, text: whole, hash: sha256(whole), metadata });
  };
  for (const rows of splitAtHeadings(text)) {
    if (rows.map((r) => r.text).join("\n").trim().length <= maxChars) add(rows);
    else {
      const first = rows[0].text.trimEnd();
      const heading = HEADING_LINE.test(first) && first.length <= Math.min(REPEATED_HEADING_CHARS, maxChars / 8) ? first : "";
      piecesOf(rows, maxChars, heading.length + 1).forEach((piece, i) => add(piece, i > 0 ? heading : ""));
    }
  }
  return chunks;
}

/** A long section's lines in pieces of at most `maxChars`, leaving every piece
 *  after the first `headingRoom` for the heading it repeats. */
function piecesOf(rows: readonly Row[], maxChars: number, headingRoom: number): Row[][] {
  const partChars = Math.min(LINE_PART_CHARS, Math.floor((maxChars - headingRoom) / 2) - 1);
  const pieces: Row[][] = [[]];
  let used = 0;
  for (const row of rows) {
    const parts = row.text.length > partChars ? longLineParts(row.text.trim(), partChars) : [row.text];
    for (const part of parts) {
      const room = pieces.length === 1 ? maxChars : maxChars - headingRoom;
      if (used + part.length > room) { pieces.push([]); used = 0; }
      if (used === 0 && !part.trim()) continue; // a piece opens on text
      pieces[pieces.length - 1].push({ line: row.line, text: part });
      used += part.length + 1;
    }
  }
  return pieces.filter((piece) => piece.length > 0);
}
