/**
 * Where each profile line came from: the record behind "how do you know my
 * name?".
 *
 * A profile line ("- Name: Kaleb Joseph Arnold" in USER.md) holds only its
 * value. A user asked their agent how it knew their full name, which they said
 * they never gave; it searched past chats, found nothing and could not say
 * (2026-12-16). Every profile write passes writeMemorySafely, so it notes here
 * each field it sets or changes: who wrote it (a tool call in a chat, the
 * background pass after a turn, sync from another machine), the chat it
 * happened in, and what that chat had read from outside (an email, a site).
 * memory_changes reads it back.
 *
 * Kept beside the profiles as `.profile-sources.jsonl`, a dot-file: the index
 * and sync skip it, and it never reaches a prompt by itself.
 */
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { externalSourcesOf } from "../data-lineage/external.js";
import type { MemoryPromotionContext } from "./promotion-gate.js";

export const PROFILE_SOURCES_FILE = ".profile-sources.jsonl";

/** Past this size the log keeps its newer half. */
const MAX_BYTES = 512 * 1024;

export interface ProfileSource {
  at: number;
  file: string;
  field: string;
  value: string;
  /** The writer: "tool" (the agent in a chat), "eot" (after a turn), "sync", ... */
  writer: string;
  /** The writer's own name for itself (promotion source), when it gave one. */
  via?: string;
  /** What the content was judged to be: what the user said, an import, ... */
  origin?: string;
  sessionId?: string;
  /** What the chat had read from outside before this write: sites, or the tool when it named none. */
  readFrom?: string[];
}

const SCALAR = /^-\s+([^:\n]{1,60}?)\s*:\s*(.+?)\s*$/;

function scalars(md: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of md.split("\n")) {
    const m = SCALAR.exec(line.trim());
    if (m) out.set(`${m[1].trim().toLowerCase()}\u0000${m[2]}`, m[1].trim());
  }
  return out;
}

/** The `- Field: value` lines `after` holds that `before` did not. */
export function newProfileFields(before: string, after: string): Array<{ field: string; value: string }> {
  const had = scalars(before);
  return [...scalars(after)].filter(([k]) => !had.has(k)).map(([k, field]) => ({ field, value: k.split("\u0000")[1] }));
}

/** Note where the fields a profile write sets came from. Never throws: a
 *  record it cannot keep never stops the write. */
export function noteProfileSources(args: {
  target: string; before: string; after: string; writer: string; promotion?: MemoryPromotionContext; now?: number;
}): void {
  // The new-install template (personality.ts) fills in placeholders, not facts.
  if (args.writer === "personality") return;
  try {
    const fields = newProfileFields(args.before, args.after).filter((f) => !/^\(.*\)$/.test(f.value));
    if (fields.length === 0) return;
    const p = args.promotion;
    const sessionId = p?.sessionId;
    const readFrom = sessionId ? externalSourcesOf(sessionId) : [];
    const at = args.now ?? Date.now();
    const lines = fields.map(({ field, value }) => JSON.stringify({
      at, file: basename(args.target), field, value, writer: args.writer,
      ...(p?.source ? { via: p.source } : {}), ...(p?.origin ? { origin: p.origin } : {}),
      ...(sessionId ? { sessionId } : {}), ...(readFrom.length ? { readFrom } : {}),
    } satisfies ProfileSource));
    const log = join(dirname(args.target), PROFILE_SOURCES_FILE);
    appendFileSync(log, lines.join("\n") + "\n", "utf-8");
    if (statSync(log).size > MAX_BYTES) {
      const kept = readFileSync(log, "utf-8").split("\n").filter(Boolean);
      writeFileSync(log, kept.slice(Math.floor(kept.length / 2)).join("\n") + "\n", "utf-8");
    }
  } catch {
    // The profile write matters more than its record.
  }
}

/** Records whose field or value holds `query`, newest first. */
export function profileSourcesMatching(memDir: string, query: string, limit = 10): ProfileSource[] {
  const log = join(memDir, PROFILE_SOURCES_FILE);
  if (!existsSync(log)) return [];
  const q = query.trim().toLowerCase();
  const out: ProfileSource[] = [];
  for (const line of readFileSync(log, "utf-8").split("\n").reverse()) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as ProfileSource;
      if (!q || r.field.toLowerCase().includes(q) || r.value.toLowerCase().includes(q)) out.push(r);
    } catch { continue; /* a torn line from a crash mid-append */ }
    if (out.length >= limit) break;
  }
  return out;
}

const WRITERS: Record<string, string> = {
  tool: "you saved it with a tool, in a chat",
  eot: "the background pass after a chat turn saved it",
  "auto-extract": "it was picked out of something the user said",
  sync: "it came from the user's other machine, by sync",
};

/** One record as a line the agent can relay. */
export function describeProfileSource(r: ProfileSource, date: (ms: number) => string): string {
  const how = WRITERS[r.writer] ?? `written by ${r.writer}`;
  const chat = r.sessionId ? ` (chat ${r.sessionId})` : "";
  const read = r.readFrom?.length ? `; that chat had read ${r.readFrom.join(", ")} before it` : "";
  const origin = r.origin ? `; judged as ${r.origin.replace(/_/g, " ")}` : "";
  return `${r.file} "${r.field}: ${r.value.slice(0, 120)}" set on ${date(r.at)}: ${how}${chat}${read}${origin}`;
}
