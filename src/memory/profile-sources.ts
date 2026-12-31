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
 * A rule ("- Greet Peter in Spanish") is noted when it is a prohibition, or when
 * the user's own words set it against one: that note is what lets it stand over
 * the prohibition in every later pass (ownersRuleOver).
 *
 * Kept beside the profiles as `.profile-sources.jsonl`, a dot-file: the index
 * and sync skip it, and it never reaches a prompt by itself.
 */
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { externalSourcesOf } from "../data-lineage/external.js";
import { hasNegation } from "./contradiction-sweep.js";
import type { RuleOverrules } from "./personality.js";
import { ruleBulletOf } from "./profile-text.js";
import { saidAgainst, type MemoryPromotionContext } from "./promotion-gate.js";

export const PROFILE_SOURCES_FILE = ".profile-sources.jsonl";

/** Past this size the log keeps its newer half. */
const MAX_BYTES = 512 * 1024;

export interface ProfileSource {
  at: number;
  file: string;
  field: string;
  value: string;
  /** For a rule: the prohibition the user said the opposite of, and whether it left the file. */
  over?: string;
  retired?: boolean;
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

const RULE = "rule";
const rulesIn = (md: string): Set<string> => new Set(md.split("\n").flatMap((line) => ruleBulletOf(line) ?? []));

/** Whether the user's newest message, which this save quotes, says a rule of the save against a prohibition already there. */
function saidOver(before: string, promotion: MemoryPromotionContext | undefined): RuleOverrules {
  const [had, saved] = [rulesIn(before), rulesIn(promotion?.evidenceContent ?? "")];
  return (rule, prohibition) => saved.has(rule) && had.has(prohibition) && saidAgainst(promotion, rule, prohibition);
}

/**
 * Which rules of `target` stand over which prohibitions because the user said so: in the
 * message this save quotes, or, for two lines the file already holds, in the one on
 * record. A prohibition saved again, or noted later than the rule, is not overruled.
 */
export function ownersRuleOver(args: { target: string; before: string; promotion?: MemoryPromotionContext }): RuleOverrules {
  const now = saidOver(args.before, args.promotion);
  const [had, saved] = [rulesIn(args.before), rulesIn(args.promotion?.evidenceContent ?? "")];
  let notes: ProfileSource[] | undefined;
  return (rule, prohibition) => {
    if (now(rule, prohibition)) return true;
    if (!had.has(rule) || !had.has(prohibition) || (saved.has(prohibition) && !saved.has(rule))) return false;
    // A record that cannot be read says nothing, so the prohibition stays.
    try { notes ??= recordsNewestFirst(dirname(args.target)).filter((r) => r.field === RULE && r.file === basename(args.target)); } catch { notes = []; }
    const newest = notes.find((r) => r.value === prohibition || (r.value === rule && r.over === prohibition));
    return newest?.over === prohibition;
  };
}

function newRules(before: string, after: string, promotion: MemoryPromotionContext | undefined): Array<Pick<ProfileSource, "field" | "value" | "over" | "retired">> {
  const [had, has] = [rulesIn(before), rulesIn(after)];
  const over = saidOver(before, promotion);
  return [...has].flatMap((value) => [
    ...(hasNegation(value) && !had.has(value) ? [{ field: RULE, value }] : []),
    ...[...had].filter((prohibition) => over(value, prohibition))
      .map((prohibition) => ({ field: RULE, value, over: prohibition, retired: !has.has(prohibition) })),
  ]);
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
    const p = args.promotion;
    const noted = [...fields, ...newRules(args.before, args.after, p)];
    if (noted.length === 0) return;
    const sessionId = p?.sessionId;
    const readFrom = sessionId ? externalSourcesOf(sessionId) : [];
    const at = args.now ?? Date.now();
    const lines = noted.map((line) => JSON.stringify({
      at, file: basename(args.target), ...line, writer: args.writer,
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

function recordsNewestFirst(memDir: string): ProfileSource[] {
  const log = join(memDir, PROFILE_SOURCES_FILE);
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf-8").split("\n").reverse().flatMap((line) => {
    if (!line.trim()) return [];
    try { return [JSON.parse(line) as ProfileSource]; } catch { return []; /* a torn line from a crash mid-append */ }
  });
}

/** Records whose field, value or retired rule holds `query`, newest first. */
export function profileSourcesMatching(memDir: string, query: string, limit = 10): ProfileSource[] {
  const q = query.trim().toLowerCase();
  return recordsNewestFirst(memDir)
    .filter((r) => !q || [r.field, r.value, r.over ?? ""].some((text) => text?.toLowerCase().includes(q))).slice(0, limit);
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
  const over = r.over ? `; the user said it against "${r.over.slice(0, 120)}", which ${r.retired ? "was retired" : "was kept beside it"}` : "";
  return `${r.file} "${r.field}: ${r.value.slice(0, 120)}" set on ${date(r.at)}: ${how}${chat}${read}${origin}${over}`;
}
