// Chat history kept by other agent apps, read in their own on-disk shapes:
// Hermes Agent's session database and OpenClaw's transcripts (the JSONL files
// older installs wrote, and the per-agent database current ones write).
//
// Output is ParsedConversation, so chunking, indexing, the "already imported"
// skip and fact extraction are the ingest pipeline's, unchanged. Only what the
// user and the agent said is kept: tool calls, tool results and reasoning are
// the other app's working state, not memory.

import * as zlib from "node:zlib";
import type { ParsedConversation, ParsedMessage } from "./parsers.js";

/** The slice of a better-sqlite3 handle these readers use. */
export interface AgentDb {
  prepare: (sql: string) => { all: () => unknown[] };
}

type Row = Record<string, unknown>;

const TITLE_CHARS = 60;

/** Text of a message whose content is a string or a list of typed blocks.
 *  Only `text` blocks count; a JSON-encoded block list is decoded first. */
function blockText(content: unknown): string {
  if (typeof content === "string") {
    const trimmed = content.trim();
    if (!trimmed.startsWith("[")) return trimmed;
    try { return blockText(JSON.parse(trimmed)); } catch { return trimmed; }
  }
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (typeof b === "string" ? b : (b as Row)?.type === "text" && typeof (b as Row).text === "string" ? (b as Row).text as string : ""))
    .filter(Boolean).join("\n").trim();
}

function titleFrom(messages: ParsedMessage[], fallback: string): string {
  const first = messages.find((m) => m.role === "user")?.content.split("\n")[0].trim() ?? "";
  if (!first) return fallback;
  return first.length > TITLE_CHARS ? `${first.slice(0, TITLE_CHARS)}…` : first;
}

function columnsOf(db: AgentDb, table: string): Set<string> {
  try {
    return new Set((db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map((c) => c.name));
  } catch {
    return new Set(); // an unreadable table is treated as absent
  }
}

const hasAll = (cols: Set<string>, names: string[]): boolean => names.every((n) => cols.has(n));

// ── Hermes Agent: state.db ──

function parseHermesDb(db: AgentDb, sessionCols: Set<string>): ParsedConversation[] {
  const titleCol = sessionCols.has("title") ? "title" : "NULL";
  const sessions = db.prepare(`SELECT id, ${titleCol} AS title, started_at FROM sessions`).all() as Row[];
  const rows = db.prepare(
    "SELECT session_id, role, content, timestamp FROM messages " +
    "WHERE role IN ('user','assistant') AND content IS NOT NULL ORDER BY session_id, timestamp, id",
  ).all() as Row[];
  const bySession = new Map<string, ParsedMessage[]>();
  for (const r of rows) {
    const text = blockText(r.content);
    if (!text) continue;
    const id = String(r.session_id);
    const seconds = typeof r.timestamp === "number" ? r.timestamp : undefined;
    const list = bySession.get(id) ?? [];
    list.push({ role: r.role as "user" | "assistant", content: text, timestamp: seconds ? Math.round(seconds * 1000) : undefined });
    bySession.set(id, list);
  }
  const out: ParsedConversation[] = [];
  for (const s of sessions) {
    const messages = bySession.get(String(s.id));
    if (!messages || messages.length < 2) continue;
    const named = typeof s.title === "string" && s.title.trim() ? s.title.trim() : "";
    out.push({
      id: `hermes-${String(s.id)}`,
      title: named || titleFrom(messages, "Hermes session"),
      messages,
      createTime: typeof s.started_at === "number" ? Math.round(s.started_at * 1000) : messages[0].timestamp,
      source: "hermes",
    });
  }
  return out;
}

// ── OpenClaw: transcript entries ──

/** One transcript entry as a message, or null for the entries that are not
 *  something a person or the agent said (model changes, compaction, tools). */
function openClawMessage(entry: unknown): ParsedMessage | null {
  const e = entry as Row | null;
  if (!e || e.type !== "message") return null;
  const m = e.message as Row | undefined;
  const role = m?.role;
  if (role !== "user" && role !== "assistant") return null;
  const text = blockText(m?.content);
  if (!text) return null;
  const at = typeof m?.timestamp === "number" ? m.timestamp : typeof e.timestamp === "string" ? Date.parse(e.timestamp) : NaN;
  return { role, content: text, timestamp: Number.isFinite(at) ? at : undefined };
}

function openClawConversation(id: string, entries: unknown[], title?: string): ParsedConversation | null {
  const messages = entries.map(openClawMessage).filter((m): m is ParsedMessage => m !== null);
  if (messages.length < 2) return null;
  return {
    id: `openclaw-${id}`,
    title: title?.trim() || titleFrom(messages, "OpenClaw session"),
    messages,
    createTime: messages.find((m) => m.timestamp)?.timestamp,
    source: "openclaw",
  };
}

/** True for the first line of an OpenClaw transcript file. */
export function isOpenClawSessionHeader(obj: unknown): boolean {
  const o = obj as Row | null;
  return !!o && o.type === "session" && typeof o.id === "string";
}

/** An OpenClaw `<sessionId>.jsonl` transcript: a header line, then entries. */
export function parseOpenClawSession(content: string): ParsedConversation[] {
  const entries: unknown[] = [];
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    try { entries.push(JSON.parse(line)); } catch { /* a torn last line is skipped; the rest still imports */ }
  }
  if (!isOpenClawSessionHeader(entries[0])) return [];
  const convo = openClawConversation(String((entries[0] as Row).id), entries.slice(1));
  return convo ? [convo] : [];
}

/** zstd arrived in Node 22.15; on an older runtime compressed events are skipped. */
const zstdDecompress = (zlib as { zstdDecompressSync?: (data: Uint8Array) => Buffer }).zstdDecompressSync;

/** A stored transcript event: plain JSON, or zstd-compressed JSON. */
function eventOf(row: Row): unknown {
  try {
    if (typeof row.event_json === "string" && row.event_json) return JSON.parse(row.event_json);
    if (row.event_zstd instanceof Uint8Array && zstdDecompress) return JSON.parse(zstdDecompress(row.event_zstd).toString("utf-8"));
  } catch { /* an unreadable event is dropped; the session keeps its other turns */ }
  return null;
}

function parseOpenClawDb(db: AgentDb, hasNodes: boolean): ParsedConversation[] {
  const titles = new Map<string, string>();
  if (hasNodes) {
    for (const n of db.prepare("SELECT current_session_id, display_name, label FROM session_nodes").all() as Row[]) {
      const name = [n.label, n.display_name].find((v) => typeof v === "string" && v.trim());
      if (name && n.current_session_id != null) titles.set(String(n.current_session_id), String(name));
    }
  }
  const rows = db.prepare("SELECT session_id, event_json, event_zstd FROM transcript_events ORDER BY session_id, seq").all() as Row[];
  const bySession = new Map<string, unknown[]>();
  for (const r of rows) {
    const id = String(r.session_id);
    const list = bySession.get(id) ?? [];
    list.push(eventOf(r));
    bySession.set(id, list);
  }
  const out: ParsedConversation[] = [];
  for (const [id, entries] of bySession) {
    const convo = openClawConversation(id, entries, titles.get(id));
    if (convo) out.push(convo);
  }
  return out;
}

// ── Entry ──

/**
 * The conversations in a database one of these apps wrote, or null when the
 * database is neither, so the caller falls back to guessing from column names.
 */
export function parseAgentDatabase(db: AgentDb): ParsedConversation[] | null {
  const sessionCols = columnsOf(db, "sessions");
  if (hasAll(sessionCols, ["id", "source", "started_at"]) && hasAll(columnsOf(db, "messages"), ["session_id", "role", "content", "timestamp"])) {
    return parseHermesDb(db, sessionCols);
  }
  if (hasAll(columnsOf(db, "transcript_events"), ["session_id", "seq", "event_json", "event_zstd"])) {
    return parseOpenClawDb(db, hasAll(columnsOf(db, "session_nodes"), ["current_session_id", "display_name", "label"]));
  }
  return null;
}
