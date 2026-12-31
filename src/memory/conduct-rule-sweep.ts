/**
 * Takes model-written rules for how to treat the user out of memory saved
 * before the write gate refused them (conduct-rule.ts, write-safely.ts).
 *
 * The gate stops new ones; this cleans what is already stored on every
 * install, and what sync brings in from a machine on an older version (sync
 * writes past the gate). 2026-12-07: the owner's memory still held "Keep
 * medical safety framing: … do not prescribe peptide dosing" inside a vial
 * note, and every chat that recalled it lectured them about their own
 * routine. The owner's call: clean it for every user, not only this one.
 *
 * A rule the user asked for stays: one whose words a message of theirs backs
 * (span-support.ts supportedBy), or a fact whose record says the
 * user told the agent so (isUserReported). Everything else in the text stays
 * too; only the rule's clauses go.
 *
 * The sweep runs over everything stored, every few hours, so a stricter
 * supportedBy would take out rules it kept until then. A rule stored before
 * supportedBy read every script is kept when the check of that time backs it
 * (askedForBefore). Which rules those are is on record in `meta`, written by
 * the first sweep that knows of the change: the time it ran, for facts, and
 * the rules it found in each file, for files, whose lines carry no date.
 *
 * - A fact is replaced by a copy without the rule (same kind, entities,
 *   origin and dates), and the old one stays as history naming it, so sync
 *   carries the change and undo can restore it. A fact that was only a rule
 *   ends with no replacement. Both through invalidateFact's "conduct-rule"
 *   check.
 * - A memory file is rewritten without the rule, its old version kept in
 *   `.history/`. Entity pages (rebuilt from facts), session summaries (their
 *   agent lines never reach recall) and project briefs (the assistant's own
 *   working notes) are left alone.
 *
 * Zero model calls: a regex over live facts and memory files, with a text
 * search of past user messages only for a line that holds a rule.
 */
import type Database from "better-sqlite3";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { conductRuleIn, withoutConductRules } from "./conduct-rule.js";
import { senderInMetadata } from "./message-sender.js";
import { userWordsOf } from "./retrieval-format.js";
import { supportedBy } from "./span-support.js";
import { isUserReported } from "./fact-provenance-label.js";
import { invalidateFact } from "./index-facts-invalidate.js";
import { endUndone, withFactActor } from "./fact-events.js";
import { linkFact } from "./fact-links.js";
import { contentWords, splitWords } from "./text-utils.js";
import { rowToFact } from "./utils.js";
import { rewriteMemoryFileKeepingHistory } from "./write-safely.js";
import type { RetainedFact } from "./types.js";
import { createLogger } from "../logger.js";

const logger = createLogger("memory.conduct-rule-sweep");

/** Past messages searched for the user's own words behind a rule. */
const MESSAGES_SEARCHED = 200;

/** The words of `rule` to search past messages for: its runs of letters, cut
 *  at digits ("reta10mg" is searched as reta). `ascii` are the unaccented
 *  Latin stretches of four letters or more; `other` are the runs holding any
 *  other letter, whole, of four characters or any length in a syllabic script. */
function searchWordsOf(rule: string): { ascii: string[]; other: string[] } {
  const letters = rule.replace(/\p{N}+/gu, " ");
  const ascii = splitWords(letters).flatMap((run) => run.split(/\P{ASCII}+/u)).filter((word) => word.length >= 4);
  const other = contentWords(letters, 4).filter((word) => /\P{ASCII}/u.test(word));
  return { ascii: [...new Set(ascii)], other: [...new Set(other)] };
}

/** The user asked for `rule`: a message of theirs, as indexed from past
 *  chats, backs its words. The two kinds of words are searched for apart, so
 *  neither takes the other's place among the messages a search returns. */
export function userAskedFor(db: InstanceType<typeof Database>, hasFts: boolean, rule: string): boolean {
  return askedForBy(supportedBy, db, hasFts, rule);
}

/** `text` as supportedBy read it before it read every script: its runs of a-z, 0-9 and @. */
const latinWordsOnly = (text: string): string => text.toLowerCase().replace(/[^a-z0-9@]+/g, " ");

/** The user asked for `rule` by the check in force before supportedBy read
 *  every script, which weighed only its Latin words. */
function askedForBefore(db: InstanceType<typeof Database>, hasFts: boolean, rule: string): boolean {
  return askedForBy((said, asked) => supportedBy(latinWordsOnly(said), latinWordsOnly(asked)), db, hasFts, rule);
}

type Backs = (said: string, rule: string) => boolean;

function askedForBy(backs: Backs, db: InstanceType<typeof Database>, hasFts: boolean, rule: string): boolean {
  const { ascii, other } = searchWordsOf(rule);
  return messageBacks(backs, db, hasFts, rule, ascii) || messageBacks(backs, db, hasFts, rule, other);
}

/** A past message of the user's found by `words` backs `rule`. */
function messageBacks(backs: Backs, db: InstanceType<typeof Database>, hasFts: boolean, rule: string, words: string[]): boolean {
  if (words.length === 0) return false;
  const rows = (hasFts
    ? db.prepare("SELECT c.text, c.metadata FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid WHERE chunks_fts MATCH ? ORDER BY rank LIMIT ?")
      .all(words.map((w) => `"${w}"`).join(" OR "), MESSAGES_SEARCHED)
    : db.prepare("SELECT text, metadata FROM chunks WHERE text LIKE ? LIMIT ?")
      .all(`%${words.reduce((a, b) => (b.length > a.length ? b : a))}%`, MESSAGES_SEARCHED)) as Array<{ text: string; metadata: string | null }>;
  return rows.some((r) => {
    const said = userWordsOf(r.text, senderInMetadata(r.metadata));
    return !!said && backs(said, rule);
  });
}

/** `meta`: when the first sweep since supportedBy read every script ran (ms). */
const FACTS_BEFORE = "conduct_rule_sweep_facts_before";
/** `meta`: the rules memory files held at that sweep and at every one since (JSON):
 *  each file's path under the memory dir, with the exact text of each rule clause,
 *  listed as many times as the file held it. */
const FILE_RULES_BEFORE = "conduct_rule_sweep_file_rules_before";

function readMeta(db: InstanceType<typeof Database>, key: string): string | undefined {
  return (db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
}

function writeMeta(db: InstanceType<typeof Database>, key: string, value: string): void {
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value);
}

// A database restored from a backup has neither record (db-backup.ts copies no
// `meta`), so its next sweep counts as the first and what was stored up to then
// as stored before. That too can only keep a rule the check of today would not.

/** Facts saved up to this time were stored before the change. The first call
 *  records now, so a fact saved between the update and the first sweep counts as
 *  stored before. That can only keep a rule, never take one out: the old check
 *  is asked beside today's, not in its place. */
function factsStoredBefore(db: InstanceType<typeof Database>): number {
  const recorded = readMeta(db, FACTS_BEFORE);
  if (recorded !== undefined) return Number(recorded);
  const now = Date.now();
  writeMeta(db, FACTS_BEFORE, String(now));
  return now;
}

export interface ConductFactSweep {
  /** Facts ended, each with the copy that replaced it (none when the fact was only a rule). */
  ended: Array<{ fact: RetainedFact; replacement?: RetainedFact }>;
}

/** Copy fact `id` with `content` in place of its text, or the live fact that
 *  already says exactly that. */
function copyWithContent(db: InstanceType<typeof Database>, hasFts: boolean, id: number, content: string): number {
  const old = db.prepare("SELECT kind, entities FROM facts WHERE id = ?").get(id) as { kind: string; entities: string };
  const same = db.prepare("SELECT id FROM facts WHERE kind = ? AND content = ? AND entities = ? AND valid_to IS NULL")
    .get(old.kind, content, old.entities) as { id: number } | undefined;
  if (same) return same.id;
  const newId = db.prepare(
    `INSERT INTO facts (kind, content, entities, confidence, evidence_for, evidence_against, source_file, source_line,
       timestamp, last_updated, valid_from, provenance, occurred_at, source_message_id, user_quote, user_quote_heard, label_source)
     SELECT kind, ?, entities, confidence, evidence_for, evidence_against, source_file, source_line,
       timestamp, ?, valid_from, provenance, occurred_at, source_message_id, user_quote, user_quote_heard, label_source FROM facts WHERE id = ?`,
  ).run(content, Date.now(), id).lastInsertRowid as number;
  linkFact(db, hasFts, newId, content, JSON.parse(old.entities || "[]") as string[]);
  return newId;
}

/** Three letters or digits in a row, of any script. A vowel sign written as a
 *  mark counts as one (दवा is three); it can't open the run. */
const THREE_IN_A_ROW = /[\p{L}\p{N}_](?:[\p{L}\p{N}_]|(?=\p{M})\p{Alphabetic}){2}/u;
/** Two in a row where each is a syllable or a word of its own (素食, 채식, キー). */
const TWO_SYLLABLES = /(?:(?=[\p{L}\p{N}])[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]){2}/u;
/** Marks that are no letter of their own: accents, viramas, an emoji's variation selector. */
const SILENT_MARKS = /(?!\p{Alphabetic})[\p{Mn}\p{Mc}]/gu;

/** What is left of a fact once its rule is out still says something. */
export function worthKeeping(rest: string): boolean {
  const letters = rest.normalize("NFC").replace(SILENT_MARKS, "");
  return THREE_IN_A_ROW.test(letters) || TWO_SYLLABLES.test(letters);
}

/** Take the rules out of every live fact that holds one the user did not ask for. */
export function sweepConductRuleFacts(db: InstanceType<typeof Database>, hasFts: boolean): ConductFactSweep {
  const result: ConductFactSweep = { ended: [] };
  const before = factsStoredBefore(db);
  // `timestamp` is when a fact was first saved: a cleaned copy, an undo and a sync keep it.
  const live = db.prepare("SELECT id, content, provenance, source_file, timestamp FROM facts WHERE valid_to IS NULL")
    .all() as Array<{ id: number; content: string; provenance: string | null; source_file: string; timestamp: number }>;
  const factById = db.prepare("SELECT * FROM facts WHERE id = ?");
  for (const row of live) {
    if (conductRuleIn(row.content) === undefined) continue;
    if (isUserReported({ provenance: row.provenance, sourceFile: row.source_file })) continue;
    if (endUndone(db, row.id)) continue;
    const cleaned = withoutConductRules(row.content, (rule) =>
      userAskedFor(db, hasFts, rule) || (row.timestamp <= before && askedForBefore(db, hasFts, rule)));
    if (cleaned.removed.length === 0) continue;
    const rest = cleaned.text.trim();
    withFactActor(db, "conduct-rule-sweep", () => {
      const replacedBy = worthKeeping(rest) ? copyWithContent(db, hasFts, row.id, rest) : undefined;
      const ended = invalidateFact(db, row.id, {
        by: "conduct-rule",
        reason: `took out a model-written rule for how to treat the user: ${cleaned.removed.join(" ")}`,
        replacedBy,
      });
      if (!ended) return;
      logger.info(`[memory] fact #${row.id}: took out "${cleaned.removed.join(" ")}"${replacedBy ? ` (now #${replacedBy})` : ""}`);
      result.ended.push({
        fact: rowToFact(factById.get(row.id) as Record<string, unknown>),
        replacement: replacedBy ? rowToFact(factById.get(replacedBy) as Record<string, unknown>) : undefined,
      });
    });
  }
  return result;
}

/** Folders under the memory dir the file sweep leaves alone (see the header). */
const LEFT_ALONE = [join("bank", "entities"), "session-summaries", "projects"];

function memoryFiles(dir: string, root: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!LEFT_ALONE.includes(relative(root, path))) out.push(...memoryFiles(path, root));
    } else if (entry.name.endsWith(".md")) {
      out.push(path);
    }
  }
  return out;
}

/** The rules in files stored before the change, as `meta` has them. The first
 *  sweep takes every rule it meets for one of them. A later sweep takes a rule
 *  for one only as often as the file held it at the sweep before, so a line
 *  written again after a sweep found it gone is judged as new. */
class FileRulesBefore {
  private readonly recorded: string | undefined;
  private readonly unmet: Record<string, string[]>;
  private readonly met: Record<string, string[]> = {};

  constructor(private readonly db: InstanceType<typeof Database>) {
    this.recorded = readMeta(db, FILE_RULES_BEFORE);
    this.unmet = JSON.parse(this.recorded ?? "{}") as Record<string, string[]>;
  }

  /** Whether `rule`, met in file `name`, was there before. Ask once for each time it is met. */
  heldIn(name: string, rule: string): boolean {
    if (this.recorded !== undefined) {
      const at = this.unmet[name]?.indexOf(rule) ?? -1;
      if (at < 0) return false;
      this.unmet[name].splice(at, 1);
    }
    (this.met[name] ??= []).push(rule);
    return true;
  }

  /** Record the rules met. Call once every file is judged. */
  write(): void {
    const met = JSON.stringify(this.met);
    if (met !== this.recorded) writeMeta(this.db, FILE_RULES_BEFORE, met);
  }
}

/** Take the rules the user did not ask for out of every memory file under
 *  `memoryDir`. Returns each rewritten file with what was taken out. With the
 *  `index` of past chats, a rule a file held before the change (see the header)
 *  is judged as it was then. */
export function sweepConductRuleFiles(
  memoryDir: string,
  userAsked: (rule: string) => boolean,
  index?: { db: InstanceType<typeof Database>; hasFts: boolean },
): Array<{ file: string; removed: string[] }> {
  const before = index && new FileRulesBefore(index.db);
  const toRewrite: Array<{ file: string; name: string; text: string; removed: string[] }> = [];
  for (const file of memoryFiles(memoryDir, memoryDir)) {
    const text = readFileSync(file, "utf-8");
    if (conductRuleIn(text) === undefined) continue;
    const name = relative(memoryDir, file);
    const cleaned = withoutConductRules(text, (rule) => {
      const heldBefore = before?.heldIn(name, rule);
      return userAsked(rule) || (!!index && !!heldBefore && askedForBefore(index.db, index.hasFts, rule));
    });
    if (cleaned.removed.length > 0) toRewrite.push({ file, name, ...cleaned });
  }
  // Before any rewrite: one that fails must not leave the first sweep unrecorded.
  before?.write();
  return toRewrite.map(({ file, name, text, removed }) => {
    rewriteMemoryFileKeepingHistory(file, text);
    logger.info(`[memory] ${name}: took out "${removed.join(" ")}"`);
    return { file, removed };
  });
}
