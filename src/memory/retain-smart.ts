/**
 * Saving facts taken from what was said after the fact: each statement is compared with
 * what is on record and, where something is near it, a model (resolver.ts) says what it
 * does to that. index-facts.ts retain saves as told; this decides first.
 */
import type Database from "better-sqlite3";
import type { RetainedFact } from "./types.js";
import { createLogger } from "../logger.js";
import { parseFactLine } from "./utils.js";
import { linkFact } from "./fact-links.js";
import { deriveEntitySlugs, loadKnownEntitySlugs } from "./entity-derive.js";
import { invalidateFact, savedFromMessage, whyKept } from "./index-facts-invalidate.js";
import { sameTextBacked, sourceToStore } from "./index-facts.js";
import { findResolverCandidates } from "./resolver-candidates.js";
import { findRepeatOf } from "./fact-repeats.js";
import { confidenceOfReplacing, copiesToReplace, endCorrected, kindOfReplacing, noteSaidAgain, provenBefore, replaceCopies, type OwnerSays, type SaidAgain } from "./fact-corrections.js";
import { inheritRefused } from "./fact-standoffs.js";
import { ownerSaidAt, provenNow } from "./owner-proof.js";
import { assertMemoryPromotionAllowed, keptQuoteOf, type MemoryPromotionContext } from "./promotion-gate.js";

const logger = createLogger("memory.retain-smart");

/** Write the row of a statement retainSmart keeps. */
function insertStatement(db: InstanceType<typeof Database>, fact: RetainedFact): RetainedFact {
  const id = db.prepare(
    `INSERT INTO facts (kind, content, entities, confidence, evidence_for, evidence_against,
       source_file, source_line, timestamp, last_updated, valid_from, provenance, occurred_at, user_quote, user_quote_heard, label_source, proven_at)
     VALUES (?, ?, ?, ?, '[]', '[]', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(fact.kind, fact.content, JSON.stringify(fact.entities), fact.confidence,
        fact.sourceFile, fact.sourceLine, fact.timestamp, fact.lastUpdated, fact.validFrom, fact.provenance ?? null,
        fact.occurredAt ?? null, fact.userQuote ?? null, fact.userQuoteHeard ? 1 : null, fact.labelSource ?? null, fact.provenAt ?? null).lastInsertRowid as number;
  return { ...fact, id };
}

export interface SmartSaveOptions {
  promotion?: MemoryPromotionContext;
  occurredAt?: number | null;
  sourceMessageId?: string;
  userNames?: string[];
  /** When the message the facts are taken from was sent, if known: the pass runs later. */
  saidAt?: number;
}

/** The fact bullets of `text`, each with the entities its words yield (the contract of retain()). */
function* statementsIn(db: InstanceType<typeof Database>, text: string): Generator<{ parsed: NonNullable<ReturnType<typeof parseFactLine>>; entities: string[]; line: number }> {
  const known = loadKnownEntitySlugs(db);
  for (const [i, line] of text.split("\n").map((each) => each.trim()).entries()) {
    const parsed = line.startsWith("- ") ? parseFactLine(line.slice(2).trim()) : null;
    if (!parsed || parsed.content.length < 3) continue;
    const entities = deriveEntitySlugs(parsed.content, parsed.entities, known);
    for (const slug of entities) known.add(slug);
    yield { parsed, entities, line: i + 1 };
  }
}

/** One statement of a smart save: what it is judged by, and its steps, which wait for nothing. */
function smartSave(
  db: InstanceType<typeof Database>, hasFts: boolean, parsed: NonNullable<ReturnType<typeof parseFactLine>>, entities: string[],
  from: { sourceFile: string; sourceLine: number }, opts: SmartSaveOptions | undefined,
) {
  const quote = keptQuoteOf(opts?.promotion);
  const stored = sourceToStore(from.sourceFile, opts?.promotion);
  const ownerSaid = () => ownerSaidAt(opts?.promotion, parsed.content);
  const saidAt = () => ownerSaid() ?? opts?.saidAt ?? Date.now();
  const replacing = {
    provenance: opts?.promotion?.origin ?? null, sourceFile: stored.sourceFile, occurredAt: opts?.occurredAt ?? null, savedAt: saidAt(),
    content: parsed.content, entities, userNames: opts?.userNames ?? [], provenAt: ownerSaid(),
  };
  // Only a statement whose time is known can be newer than another (fact-corrections.ts).
  const at = opts?.occurredAt ?? opts?.saidAt;
  const same = sameTextBacked(db, parsed.content, stored, opts?.promotion);
  const said = at === undefined ? undefined : same?.fact ?? findRepeatOf(db, hasFts, replacing);
  const ownerSays: OwnerSays = (wholeRule, hangs) => provenNow(opts?.promotion, parsed.content, wholeRule, hangs);
  const insert = (copies: RetainedFact[], now: number) => insertStatement(db, {
    kind: kindOfReplacing(copies, parsed.kind), content: parsed.content, entities,
    confidence: copies.length > 0 ? confidenceOfReplacing(copies, parsed.confidence) : parsed.confidence, evidenceFor: [], evidenceAgainst: [],
    sourceFile: stored.sourceFile, labelSource: stored.labelSource ?? null, sourceLine: from.sourceLine, timestamp: saidAt(), provenAt: ownerSaid() ?? null, lastUpdated: now,
    occurredAt: opts?.occurredAt ?? null,
    validFrom: now, validTo: null, provenance: opts?.promotion?.origin ?? null,
    userQuote: quote?.text ?? null, userQuoteHeard: quote?.heard ?? false,
  });
  return {
    /** What a resolver's end of another fact is judged by, and when it was said: where a model
     *  alone read it as said again, it ends nothing said since (fact-corrections.ts provenBefore). */
    replacing: ({ replace: copies, proof }: SaidAgain) => (proof?.judged ? { ...replacing, occurredAt: null, savedAt: provenBefore(db, copies) } : replacing),
    same, said,
    /** When the user said just this, if they did: all there is to save of one that stands. */
    ownerSaid,
    /** The current copies it takes the place of. */
    repeats: (): SaidAgain => (said && at !== undefined ? copiesToReplace(db, hasFts, { ...replacing, at, sourceMessageId: opts?.sourceMessageId }, said, ownerSays) : { replace: [] }),
    save: ({ replace: copies, proof }: SaidAgain) => (copies.length > 0
      ? replaceCopies(db, copies, { by: "resolver", replacing, proof }, () => insert(copies, Date.now())) : insert([], Date.now())),
    /** End what the saved fact corrects. */
    correct: (saved: RetainedFact): RetainedFact[] => (at === undefined ? []
      : endCorrected(db, hasFts, saved, { by: "resolver", ownerSays, sourceMessageId: opts?.sourceMessageId, replacing: { ...replacing, savedAt: at } })),
  };
}

/** What retainSmart would write of `text`, were every statement new to the resolver: for a
 *  save that is tried out and taken back (owner-judged.ts). */
export function tryRetainSmart(db: InstanceType<typeof Database>, hasFts: boolean, text: string, sourceFile: string, opts?: SmartSaveOptions): void {
  for (const { parsed, entities, line } of statementsIn(db, text)) {
    const { same, said, repeats, save, correct } = smartSave(db, hasFts, parsed, entities, { sourceFile, sourceLine: line }, opts);
    const again = repeats();
    if ((same || said) && again.replace.length === 0) continue;
    if (opts?.sourceMessageId && savedFromMessage(db, parsed.content, opts.sourceMessageId)) continue;
    const saved = save(again);
    if (saved) correct(saved);
  }
}

export async function retainSmart(
  db: InstanceType<typeof Database>,
  hasFts: boolean,
  text: string,
  sourceFile: string,
  sourceLine = 0,
  opts?: SmartSaveOptions & { candidateLimit?: number; resolverOpts?: { provider?: "ollama" | "anthropic" | "openai" | "auto"; model?: string } }
): Promise<{ facts: RetainedFact[]; ended: RetainedFact[]; decisions: Array<{ content: string; op: string; targetId?: number; reason: string }> }> {
  assertMemoryPromotionAllowed(text, opts?.promotion?.target ?? "memory:retain", opts?.promotion);
  const { resolveFact } = await import("./resolver.js");
  const candidateLimit = opts?.candidateLimit ?? 5;
  const facts: RetainedFact[] = [];
  const ended: RetainedFact[] = [];
  const decisions: Array<{ content: string; op: string; targetId?: number; reason: string }> = [];

  for (const { parsed, entities, line } of statementsIn(db, text)) {
    const { replacing: judgedBy, same, said, ownerSaid, repeats, save, correct } = smartSave(db, hasFts, parsed, entities, { sourceFile, sourceLine: sourceLine + line }, opts);
    const again = repeats();
    const [copies, replacing] = [again.replace, judgedBy(again)];
    if (same && copies.length === 0) {
      same.gain?.(ownerSaid());
      noteSaidAgain(db, same.fact, ownerSaid());
      logger.info(`[memory] nothing saved — fact #${same.fact.id} has this text${same.gain ? ", and now the user's words for it" : ""}`);
      decisions.push({ content: parsed.content, op: "NOOP", reason: "a fact has this text" });
      continue;
    }
    if (said && copies.length === 0) {
      noteSaidAgain(db, said, ownerSaid());
      decisions.push({ content: parsed.content, op: "NOOP", reason: `fact #${said.id} says this` });
      continue;
    }
    if (opts?.sourceMessageId && savedFromMessage(db, parsed.content, opts.sourceMessageId)) {
      logger.info(`[memory] nothing saved — the agent already saved this from the same message: ${parsed.content.slice(0, 80)}`);
      decisions.push({ content: parsed.content, op: "NOOP", reason: "already saved from the same message" });
      continue;
    }
    const candidates = findResolverCandidates(db, hasFts, parsed.content, entities, candidateLimit).filter((c) => !copies.some((copy) => copy.id === c.id));
    const decision = await resolveFact(parsed.content, candidates, opts?.resolverOpts);
    decisions.push({ content: parsed.content, op: decision.op, targetId: decision.targetId, reason: decision.reason });

    if (decision.op === "NOOP" && copies.length === 0) continue;
    // A change the resolver may not make (index-facts-invalidate.ts) ends
    // nothing. The new statement is kept as a fact of its own unless a current
    // fact it may trust as much is a copy of it (fact-repeats.ts): kept unconditionally, a background copy of what
    // the agent had just saved ("User's cousin Odalys keeps her sailboat …
    // slip 14") became a duplicate that update_fact matched twice or half
    // (fd10f5a4); dropped unconditionally, a sailboat fact the resolver
    // misjudged as an update of the cousin fact was lost, with the agent
    // claiming it saved (9115bd39).
    let op = decision.op;
    let takenFor: number | undefined;
    if ((op === "UPDATE" || op === "DELETE") && decision.targetId !== undefined
      && whyKept(db, decision.targetId, { by: "resolver", replacing })) {
      if (copies.length === 0 && findRepeatOf(db, hasFts, replacing)) {
        logger.info(`[memory] resolver may not end fact #${decision.targetId}; nothing saved — already stored: ${decision.reason}`);
        continue;
      }
      logger.info(`[memory] resolver may not end fact #${decision.targetId}; saved as a new fact: ${decision.reason}`);
      [op, takenFor] = ["ADD", decision.targetId];
    }

    try {
      const saved = save(again);
      if (!saved) continue;
      const factId = saved.id!;
      // Where the resolver takes it for one the user is asked about, it stands where that does.
      if (takenFor !== undefined) inheritRefused(db, factId, [takenFor]);

      // UPDATE or DELETE, the old one stale or false: either way what the new
      // statement says is the reason, so it is stored and named as such.
      if ((op === "UPDATE" || op === "DELETE") && decision.targetId !== undefined) {
        const ended = invalidateFact(db, decision.targetId, { by: "resolver", reason: `superseded by ${factId}: ${op === "DELETE" ? "said to be false: " : ""}${decision.reason}`, replacedBy: factId, replacing });
        if (ended) logger.info(`[memory] fact #${decision.targetId} replaced by #${factId}: ${decision.reason}`);
      }

      linkFact(db, hasFts, factId, parsed.content, saved.entities);
      facts.push(saved);
      ended.push(...correct(saved));
    } catch (e) {
      const msg = (e as Error).message;
      logger.warn(`[memory] retainSmart failed on "${parsed.content.slice(0, 60)}": ${msg}`);
    }
  }

  return { facts, ended, decisions };
}
