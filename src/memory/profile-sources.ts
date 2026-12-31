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
 * the user said it against one (owner-proof.ts saidAgainst). Where both were
 * kept, that note keeps the rule beside the prohibition in later passes until it
 * is spent (ownersRuleOver). It never retires anything. The log only grows, so a
 * spent note stays as history, with the line that spent it after it.
 *
 * Kept beside the profiles as `.profile-sources.jsonl`, a dot-file: the index
 * and sync skip it, and it never reaches a prompt by itself.
 */
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { externalSourcesOf } from "../data-lineage/external.js";
import { findContradictions, hasNegation } from "./contradiction-sweep.js";
import { isExactOpposite } from "./fact-opposites.js";
import type { RuleOverrules } from "./proven-rules.js";
import { ruleBulletOf } from "./profile-text.js";
import { ownerNowSays, ownerSaysWordForWord, saidAgainst, type OwnerProof } from "./owner-proof.js";
import type { MemoryPromotionContext } from "./promotion-gate.js";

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
  /** A model judged that the user's message said it: it is not the rule word for word. */
  judged?: true;
  /** For a prohibition: what the user had said against it stopped counting here. */
  spent?: true;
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

type RuleNote = Pick<ProfileSource, "field" | "value" | "over" | "retired" | "judged" | "spent">;

/** When `rule` was last put on record in this file, if it is; a record that cannot be read may say just now. */
function notedAt(target: string, rule: string): number | undefined {
  try {
    return recordsNewestFirst(dirname(target)).find((r) => r.field === RULE && r.file === basename(target) && r.value === rule)?.at;
  } catch { return Infinity; }
}

/** What a write says of rules: those the file had, those saved, which rule the user is
 *  proven to say, and against which older opposite, and which prohibition is said or saved again. */
function ruleWrite({ target, before, promotion, saved }: { target: string; before: string; promotion?: MemoryPromotionContext; saved?: string }) {
  const [had, given] = [rulesIn(before), rulesIn(saved ?? promotion?.evidenceContent ?? "")];
  const said = (rule: string, prohibition: string): OwnerProof => given.has(rule) && had.has(prohibition) && saidAgainst(promotion, rule, prohibition, notedAt(target, prohibition));
  return {
    had, said,
    /** Beside a `prohibition` it may contradict, which was not said since. */
    proven: (rule: string, prohibition: string): OwnerProof => given.has(rule)
      && ownerNowSays(promotion, rule, [...had].some((other) => isExactOpposite(rule, other)), { latest: notedAt(target, prohibition) }),
    // No line of this write, so nothing a model is asked about.
    again: (prohibition: string) => given.has(prohibition) || ownerSaysWordForWord(promotion, prohibition),
  };
}

/** The notes in force on a file: a rule the user said against a prohibition when both were
 *  kept. The newest word on a prohibition decides, so one noted again since has none. */
function notesInForce(target: string): Array<{ rule: string; prohibition: string }> {
  const notes = recordsNewestFirst(dirname(target)).filter((r) => r.field === RULE && r.file === basename(target));
  return notes.flatMap(({ value, over, retired }, i) => (over === undefined || retired !== false
    || notes.slice(0, i).some((later) => later.value === over || (later.value === value && later.over === over)) ? [] : [{ rule: value, prohibition: over }]));
}

/**
 * What stands for a rule of `target` against a prohibition in it (proven-rules.ts): the user
 * says it in the message this save quotes, or a note is in force, for two lines the file holds,
 * that they did. A note only keeps its rule beside the prohibition, never takes a line out,
 * and is spent the moment the prohibition is said or saved again by anyone, or a write
 * finds it gone, so that a line put back by hand is the newest. `saved`: what the write
 * adds, when `promotion` does not say.
 */
export function ownersRuleOver(args: { target: string; before: string; promotion?: MemoryPromotionContext; saved?: string }): RuleOverrules {
  const { had, said, proven, again } = ruleWrite(args);
  let notes: ReturnType<typeof notesInForce> | undefined;
  return (rule, prohibition) => {
    if (said(rule, prohibition)) return "said";
    if (proven(rule, prohibition)) return "proven";
    if (!had.has(rule) || !had.has(prohibition) || again(prohibition)) return undefined;
    // A record that cannot be read says nothing, so the prohibition stays.
    try { notes ??= notesInForce(args.target); } catch { notes = []; }
    return notes.some((note) => note.rule === rule && note.prohibition === prohibition) ? "noted" : undefined;
  };
}

/** The rule notes of a write, oldest first: the ones it spends, then what it adds. */
function ruleNotes(args: { target: string; before: string; after: string; promotion?: MemoryPromotionContext }): RuleNote[] {
  const { had, proven, again } = ruleWrite(args);
  const has = rulesIn(args.after);
  const mayContradict = (rule: string, prohibition: string) => hasNegation(prohibition) && !hasNegation(rule)
    && findContradictions([{ text: prohibition, payload: 0 }, { text: rule, payload: 1 }]).length > 0;
  const spent = new Set(notesInForce(args.target).map(({ prohibition }) => prohibition).filter((p) => !had.has(p) || !has.has(p) || again(p)));
  return [
    ...[...spent].map((value) => ({ field: RULE, value, spent: true as const })),
    ...[...has].flatMap((value): RuleNote[] => [
      ...(hasNegation(value) && (!had.has(value) || ownerSaysWordForWord(args.promotion, value)) ? [{ field: RULE, value }] : []),
      ...[...had].filter((prohibition) => mayContradict(value, prohibition)).flatMap((prohibition) => {
        const proof = proven(value, prohibition);
        return proof ? [{ field: RULE, value, over: prohibition, retired: !has.has(prohibition), ...(proof === "judged" ? { judged: true as const } : {}) }] : [];
      }),
    ]),
  ];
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
    const noted = [...fields, ...ruleNotes(args)];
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
  const over = r.over ? `; ${r.judged ? "the user's message was judged to say it" : "the user said it"} against "${r.over.slice(0, 120)}", which ${r.retired ? "was retired" : "was kept beside it"}` : "";
  if (r.spent) return `${r.file}: from ${date(r.at)} on, "${r.value.slice(0, 120)}" was no longer overruled by what the user had said before`;
  return `${r.file} "${r.field}: ${r.value.slice(0, 120)}" set on ${date(r.at)}: ${how}${chat}${read}${origin}${over}`;
}
