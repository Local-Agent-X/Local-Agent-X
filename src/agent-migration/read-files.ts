/**
 * Reading another app's data folder: plain files only, never through a link,
 * and never the files that hold its keys and sign-ins (`readText` refuses
 * them by name, so a reader cannot open one by mistake).
 */
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import type { ParsedConversation } from "../conversation/parsers.js";
import { AGENT_LABEL, type SourceAgent } from "./types.js";

const require = createRequire(import.meta.url);

/** A memory or profile file larger than this is not a notes file. */
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
/** A note longer than this is split at paragraph breaks so each piece indexes whole. */
const MAX_NOTE_CHARS = 3000;

export const isDir = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
export const isFile = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;

/** Where these apps keep keys and sign-ins. No reader here opens one, whoever asks. */
const SECRET_FILE = /(^|[\\/])(\.env(\.[^\\/]*)?|auth\.json|auth-profiles\.json|credentials[\\/].*)$/i;

/** The text of a regular file, or null when it is missing, a link, too large,
 *  unreadable, or one of the files that hold keys and sign-ins. */
export function readText(path: string): string | null {
  if (SECRET_FILE.test(path)) return null;
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > MAX_TEXT_BYTES) return null;
  try { return readFileSync(path, "utf-8"); } catch { return null; }
}

/**
 * The records of a JSONL file, read a chunk at a time so a transcript of
 * hundreds of megabytes is never held whole and the server keeps answering
 * while it is read. `mayHold` sees each raw line first: one it rejects is
 * skipped without being parsed. Links, the files that hold keys and sign-ins,
 * and malformed lines yield nothing; a read error ends the file with a throw.
 */
export async function* jsonlRecords(path: string, mayHold?: (line: string) => boolean): AsyncGenerator<Record<string, unknown>> {
  if (SECRET_FILE.test(path) || !isFile(path)) return;
  const parse = (line: string): Record<string, unknown> | null => {
    if (!line.trim() || (mayHold && !mayHold(line))) return null;
    try {
      const entry = JSON.parse(line);
      return entry && typeof entry === "object" ? (entry as Record<string, unknown>) : null;
    } catch { return null; } // a torn last line or a malformed record
  };
  let rest = "";
  for await (const chunk of createReadStream(path, { encoding: "utf-8" })) {
    const lines = (rest + (chunk as string)).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      const entry = parse(line);
      if (entry) yield entry;
    }
  }
  const last = parse(rest);
  if (last) yield last;
}

export function readJson(path: string): unknown {
  const text = readText(path);
  if (text === null) return null;
  try { return JSON.parse(text); } catch { return null; }
}

/** Names of the regular files directly inside `dir` (none when it is not a folder). */
export function listFiles(dir: string): string[] {
  if (!isDir(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort();
}

export function listDirs(dir: string): string[] {
  if (!isDir(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

/** Rows of a query against a database another app owns, opened read-only.
 *  Empty when the file or the table is not there. */
export function readRows(path: string, sql: string): Array<Record<string, unknown>> {
  if (!isFile(path)) return [];
  let db: { prepare: (sql: string) => { all: () => unknown[] }; close: () => void } | undefined;
  try {
    const Database = require("better-sqlite3");
    db = new Database(path, { readonly: true, fileMustExist: true });
    return db!.prepare(sql).all() as Array<Record<string, unknown>>;
  } catch {
    return []; // a schema this reader does not know yields nothing rather than a failed import
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

function splitLong(note: string): string[] {
  if (note.length <= MAX_NOTE_CHARS) return [note];
  const out: string[] = [];
  let current = "";
  for (const para of note.split(/\n{2,}/)) {
    if (current && current.length + para.length + 2 > MAX_NOTE_CHARS) { out.push(current); current = ""; }
    current = current ? `${current}\n\n${para}` : para;
  }
  if (current) out.push(current);
  return out;
}

/** A markdown file as separate notes: one per heading section. */
function markdownNotes(text: string): string[] {
  const sections: string[] = [];
  let current: string[] = [];
  for (const line of text.split("\n")) {
    if (/^#{1,6}\s/.test(line) && current.some((l) => l.trim())) { sections.push(current.join("\n")); current = []; }
    current.push(line);
  }
  sections.push(current.join("\n"));
  return sections;
}

/**
 * A memory file as a conversation the ingest pipeline takes: each note is one
 * entry with no reply, the same reading a table of stored memories gets. The
 * id carries the content's hash, so an unchanged file is skipped on a second
 * import and an edited one comes in again.
 */
export function notesConversation(
  agent: SourceAgent,
  label: string,
  text: string,
  opts: { delimiter?: string; date?: number } = {},
): ParsedConversation | null {
  const raw = opts.delimiter ? text.split(opts.delimiter) : markdownNotes(text);
  const notes = raw.map((n) => n.trim()).filter(Boolean).flatMap(splitLong);
  if (notes.length === 0) return null;
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 12);
  return {
    id: `${agent}-notes-${label.replace(/[^A-Za-z0-9._-]+/g, "_")}-${hash}`,
    title: `${AGENT_LABEL[agent]} ${label}`,
    messages: notes.map((content) => ({ role: "user" as const, content, timestamp: opts.date })),
    createTime: opts.date,
    source: agent,
  };
}
