import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { MemoryIndex } from "./index-core.js";
import type { FactKind } from "./types.js";
import { extractIdentityFactsWithLLM, type IdentityFacts } from "../classifiers/identity-extract.js";
import {
  writeMemorySafely,
  appendProfileOverflow,
  runMemoryGate,
  MemoryWriteBlocked,
  MAX_PROFILE_CHARS,
} from "./write-safely.js";
import { compactProfileIfOverCap } from "./personality-confirmed.js";
import { stripHarnessScaffolding } from "../sanitize.js";
import { createUserEvidenceCapability, mintedOrigin, TAINTED_SOURCE_SUFFIX, type MemoryPromotionClaims, type MemoryPromotionContext } from "./promotion-gate.js";
import { TAINTED_FACT_SOURCE_PREFIX, userStatementSource } from "./fact-provenance-label.js";
import { externalContentVerdict } from "../data-lineage/external.js";
import { outsidePastes, pastesIn, wordsIn } from "../session/typed-parts.js";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { isHarnessRow } from "../harness-rows.js";
import { sentByOf } from "../sent-by.js";
import { answeredOwnerMessage, newestOwnerMessage, ownerMessageAt } from "../session/turn-starter.js";
import type { NewestMessage } from "./owner-judged.js";
import { quoteMatcher, type OwnerQuote } from "./owner-quote.js";
import { supportedBy } from "./span-support.js";
import { newConductRule, typedRulesIn } from "./conduct-rule.js";
import { normalizeFactLine } from "./fact-split.js";
import { quotesToKeep } from "./stored-user-quote.js";

import { createLogger } from "../logger.js";
import { withProfileWrite } from "./profile-write-queue.js";
import { establishedName } from "./profile-name.js";
import { profileText, userNameIn } from "./profile-text.js";
import { setUserScalarField } from "./personality.js";
const logger = createLogger("memory.auto-extract");

type PromotionFor = (content: string, target: string, key: string, confidence: number) => MemoryPromotionContext | null;

/** Where each profile keeps its Name line, and the promotion key a name is checked under. */
const PROFILE_NAME = {
  user: { file: "USER.md", target: "memory:profile:user", key: "user_name", label: "USER", profile: "user" },
  agent: { file: "IDENTITY.md", target: "memory:profile:identity", key: "agent_name", label: "IDENTITY", profile: "identity" },
} as const;


/**
 * Fill in a profile's Name (the user's in USER.md, the agent's in IDENTITY.md) from
 * what one message said, only while the profile gives none. Never replace it here.
 *
 * This pass reads one message alone, so a name in it is not always the one it seems:
 * "Je m'appelle Pierre", said testing the voice's French, renamed the user Pierre; a
 * message about his wife renamed him Jenny; and the user's own name renamed the agent
 * Peter (2026-11-03..05). Each Name line goes into every prompt, and a correction
 * ("stop calling me Pierre") saved a fact but never wrote the line back. Changing a
 * name already given is a deliberate act, made with the conversation in view: the
 * agent's memory_set_user_field (profile "identity" for its own).
 *
 * Returns true to stop the whole pass (a blocked or overflowing write), as before.
 */
async function fillProfileName(args: {
  memory: MemoryIndex;
  who: "user" | "agent";
  name: string;
  sessionId: string;
  promotionFor: PromotionFor;
}): Promise<boolean> {
  const { memory, who, name, sessionId, promotionFor } = args;
  const spot = PROFILE_NAME[who];
  const path = join(memory["memoryDir"], spot.file);
  if (!existsSync(path)) return false;
  return withProfileWrite(memory["memoryDir"], async () => {
    let content = readFileSync(path, "utf-8");
    const current = establishedName(profileText(content));
    if (current !== "") {
      if (current.toLowerCase() !== name.toLowerCase()) {
        logger.info(`[memory] Auto-extract kept the ${who}'s name "${current}"; "${name}" was heard in one message, not set`);
      }
      return false;
    }
    content = setUserScalarField(content, "Name", name, spot.profile);
    if (content.length > MAX_PROFILE_CHARS) content = await compactProfileIfOverCap(content, MAX_PROFILE_CHARS);
    if (content.length > MAX_PROFILE_CHARS) {
      // No model turn to hand this to (unattended background pass): never drop the
      // name, park it in the daily log instead.
      appendProfileOverflow({
        memory,
        target: path,
        content: `- Name: ${name}`,
        source: "auto-extract",
        sessionId,
        reason: `${spot.file} would be ${content.length}/${MAX_PROFILE_CHARS} chars after consolidation`,
        promotion: promotionFor(name, "memory:daily-log", spot.key, 1) ?? undefined,
      });
      return true;
    }
    try {
      writeMemorySafely({
        content,
        source: "auto-extract",
        target: path,
        mode: "overwrite",
        promotion: promotionFor(name, spot.target, spot.key, 1)!,
      });
      memory.markDirty();
      logger.info(`[memory] Auto-saved ${who} name: ${name}`);
    } catch (e) {
      if (e instanceof MemoryWriteBlocked) {
        logger.warn(`[memory] Auto-extract ${spot.label} write blocked: ${e.reason}`);
        return true;
      }
      throw e;
    }
    return false;
  });
}

/** The pieces of `message` the user typed. A paste is in it too, and so is the blank line
 *  two typed pieces were joined with. */
const typedPiecesOf = (message: string): string[] => outsidePastes(wordsIn(message)).flatMap((piece) => piece.split(/\n\s*\n/));

/** What the user's record bears out of a fact taken from `span`: its quote, which is the
 *  fact's own text where they typed that very text, and the rules in it they typed. */
function borneOut(fact: string, span: string, message: string, heard: boolean): Pick<MemoryPromotionClaims, "quotes" | "keptQuotes" | "typedRules"> {
  const pieces = typedPiecesOf(message);
  const typed = quoteMatcher(pieces);
  const quote = typed(fact) ? fact : span;
  const quotes: OwnerQuote[] = [{ fact, quote, found: typed(quote) ? "turn" : "no" }];
  return { quotes, keptQuotes: quotesToKeep(quotes, { saved: fact, message: pieces, heard }), typedRules: typedRulesIn(fact, typed) };
}

const SENTENCE_END = /(?<=[.!?])\s+|(?<=[\u3002\uFF01\uFF1F])|\n/;

/** The whole sentence, or sentences, of `piece` that `span` stands in. */
function sentenceOf(piece: string, span: string): string {
  const at = piece.indexOf(span);
  const head = piece.slice(0, at).split(SENTENCE_END).at(-1)!;
  // Split with the span's own end before it, so a span that ends a sentence takes no more.
  const tail = (span.slice(-1) + piece.slice(at + span.length)).split(SENTENCE_END)[0].slice(1);
  return normalizeFactLine(head + span + tail);
}

/** A fact taken from `span`, and what bears it out. One that is a rule for how to treat
 *  the user in words they did not type is their own sentence instead, when the span is
 *  about it: such a rule is saved only as they said it (write-safely.ts), and nobody is
 *  there to be told so. */
function asTheySaidIt(fact: string, span: string, message: string): { content: string; evidenceSpan: string } {
  const pieces = typedPiecesOf(message);
  const piece = pieces.find((p) => p.includes(span));
  const reworded = newConductRule(fact, "", typedRulesIn(fact, quoteMatcher(pieces))) !== undefined;
  if (!reworded || !piece || !supportedBy(span, fact)) return { content: fact, evidenceSpan: span };
  const content = sentenceOf(piece, span);
  return { content, evidenceSpan: content };
}

/** The message of the turn's rows, when it is all the user said in the turn, `typed` is all
 *  of it, and its row's record says they wrote it. Then it may prove a change of mind as the
 *  one a tool's save quotes does (owner-proof.ts). */
function newestIn(turnRows: readonly unknown[] | null | undefined, typed: string, of: { memoryDir: string; chat?: string; at: number; number: number }): NewestMessage | undefined {
  const [row, ...more] = ((turnRows ?? []) as ChatCompletionMessageParam[]).filter((each) => each.role === "user" && !isHarnessRow(each));
  const by = sentByOf(row);
  const message = typed.trim();
  const whole = typeof row?.content === "string" && row.content.trim() === message && wordsIn(typed) === typed && pastesIn(typed).length === 0;
  const theirs = by?.who === "owner" && !by.unproven && (by.parts ?? [message]).join("").trim() === message;
  return more.length === 0 && whole && theirs 
    ? { message, name: userNameIn(of.memoryDir), chat: of.chat, at: of.at, isNewest: () => newestOwnerMessage() === of.number } : undefined;
}

/** A fact to save, and the kind of thing the classifier found it as. */
interface Extracted { content: string; what: string; kind: FactKind; confidence: number; promotion: MemoryPromotionContext }

/** The audit label an extracted fact is declared under (what is stored:
 *  index-facts.ts sourceToStore): the user's own statement, or theirs in the pass's words. */
function extractedSource(promotion: MemoryPromotionContext, heard: boolean): string {
  const tainted = promotion.source?.endsWith(TAINTED_SOURCE_SUFFIX);
  const own = promotion.origin === "user_statement";
  const label = tainted ? `${TAINTED_FACT_SOURCE_PREFIX}-user-statement` : own ? "agent-tool:user-statement" : "agent-tool:auto-model-clean-user-statement";
  return userStatementSource(label, heard);
}

/**
 * Auto-extract durable identity facts from a user message and persist to
 * IDENTITY.md / USER.md.
 *
 * Replaced the prior regex-driven extraction in May 2026 because the rename
 * regex `^([A-Z][a-zA-Z]{1,15})(?:\.|!|\s*$)` was misfiring on every short
 * capitalized message ending in a period — "Done." / "Cool." / "Welcome."
 * tried to rename the agent. STOP_WORDS gated some but not all. Now an LLM
 * classifier handles extraction; if it returns null the regex path is NOT
 * used as a fallback (no extraction is safer than a wrong durable write).
 */
export async function autoExtractAndSave(
  memory: MemoryIndex,
  userMessage: string,
  assistantResponse: string,
  sessionId?: string,
  hasExternalTaint?: boolean,
  userMessageId?: string,
  /** The message is a transcript of what the user said aloud. */
  heard = false,
  /** The turn's own rows, by which the message is known to be the user's (newestIn). */
  turnRows?: readonly unknown[] | null,
): Promise<void> {
  // When the message arrived. Without a record, now: the turn has just ended, and the
  // classifier's call below takes its time.
  const number = answeredOwnerMessage(sessionId);
  const saidAt = ownerMessageAt(number) ?? Date.now();
  // Session-level external-content gate (D6), decided PER FACT. When the
  // SESSION ingested external content (web/http/browser/MCP; see
  // data-lineage/external.ts), a fact whose text carries bytes of that content
  // is refused — that is the injection-into-memory risk D6 exists for — and a
  // fact we cannot adjudicate (content never captured, or too long to fully
  // fingerprint) is skipped as the whole turn used to be. A fact proven free
  // of the external bytes is saved, marked `:tainted-external` so recall
  // renders it untrusted (fact-provenance-label.ts). The residual risk is
  // accepted knowingly: an LLM paraphrase of injected text shares no shingle
  // with its source, so the overlap check cannot see it. The alternative —
  // no durable memory for any session that touched the web — skipped 162
  // turns on one box and left an evening's setup work unremembered; the
  // provenance mark is what lets a later reader discount such a fact. Explicit
  // remember/memory_save tool calls are unchanged (gated + provenance-marked).
  const sid = sessionId ?? "default";
  const promotionSource = hasExternalTaint ? `auto-extract${TAINTED_SOURCE_SUFFIX}` : "auto-extract";
  const clearsExternalContent = (content: string, target: string, key: string): boolean => {
    // Only the Facts DB carries per-row provenance to recall time (the rule
    // isFactDbPromotion encodes for explicit saves): a profile file or the
    // daily log would render a tainted line under a trusted label.
    if (target !== "memory:retain") {
      logger.info(`[memory] Auto-extract skipped ${key}: session ingested external content and ${target} cannot carry per-row provenance (D6) sess=${sid}`);
      return false;
    }
    const outcome = externalContentVerdict(sid, content);
    if (outcome.verdict === "clean") return true;
    const why = outcome.verdict === "overlap"
      ? `overlaps external content read this session (${outcome.evidence.map((e) => e.target.slice(0, 80)).join(", ")})`
      : "external content this session is not fully fingerprinted, so the fact cannot be proven clean";
    logger.warn(`[memory] Auto-extract skipped ${key}: ${why} (session-taint gate D6) sess=${sid}`);
    return false;
  };
  // Strip harness scaffolding (system-reminder blocks, anti-loop / self-check
  // nudges) BEFORE the taint check and classifier — it's injected by the
  // harness, not user-authored, and must never become a durable fact.
  userMessage = stripHarnessScaffolding(userMessage);
  assistantResponse = stripHarnessScaffolding(assistantResponse);
  if (!userMessage.trim()) {
    logger.info("[memory] Auto-extract skipped: no user-authored content after scaffolding strip");
    return;
  }

  // Pre-flight skip on tainted inputs — keeps the LLM classifier from
  // even seeing obvious injection material. The per-write gate inside
  // writeMemorySafely / appendToDailyLogSafely is the load-bearing
  // safety: it blocks on threshold instead of just warning.
  try {
    const { checkMemoryTaint } = await import("../sanitize.js");
    const taint = checkMemoryTaint(userMessage);
    if (!taint.safe) {
      logger.info(`[memory] Auto-extract skipped: ${taint.reason}`);
      return;
    }
    const taintReply = checkMemoryTaint(assistantResponse);
    if (!taintReply.safe) {
      logger.info(`[memory] Auto-extract skipped (assistant): ${taintReply.reason}`);
      return;
    }
  } catch {
  }

  let facts: IdentityFacts | null = null;
  try {
    facts = await extractIdentityFactsWithLLM(userMessage);
  } catch (e) {
    logger.warn(`[memory] identity classifier failed: ${(e as Error).message}`);
    return;
  }
  if (!facts) return;

  const newest = newestIn(turnRows, userMessage, { memoryDir: memory["memoryDir"], chat: sessionId, at: saidAt, number });
  const promotionFor = (
    fact: string,
    target: string,
    key: string,
    confidence: number,
    index?: number,
  ): MemoryPromotionContext | null => {
    const recorded = facts?.evidence_spans?.[key];
    const span = Array.isArray(recorded) ? recorded[index ?? 0] : recorded;
    if (typeof span !== "string" || !userMessage.includes(span)) {
      logger.warn(`[memory] Auto-extract rejected ${key}: missing exact supporting span`);
      return null;
    }
    const { content, evidenceSpan } = target === "memory:retain" ? asTheySaidIt(fact, span, userMessage) : { content: fact, evidenceSpan: span };
    if (hasExternalTaint && !clearsExternalContent(content, target, key)) return null;
    try {
      const capability = createUserEvidenceCapability({
        content, target, source: promotionSource, sessionId: sid,
        provenance: "user_statement", confidence, userMessage, evidenceSpan,
        ...borneOut(content, evidenceSpan, userMessage, heard),
        // One for all the facts of the message, which are judged in one call.
        ...(newest ? { newest } : {}),
      });
      return {
        origin: mintedOrigin(capability), capability, evidenceContent: content, target,
        source: promotionSource, sessionId: sid,
        provenance: "user_statement", confidence,
      };
    } catch (e) {
      logger.warn(`[memory] Auto-extract rejected ${key}: ${(e as Error).message}`);
      return null;
    }
  };

  const fillName = (who: "agent" | "user", name: string) => fillProfileName({ memory, who, name, sessionId: sid, promotionFor });
  if (facts.agent_name && promotionFor(facts.agent_name, PROFILE_NAME.agent.target, PROFILE_NAME.agent.key, 1)) {
    if (await fillName("agent", facts.agent_name)) return;
  }
  if (facts.user_name && promotionFor(facts.user_name, PROFILE_NAME.user.target, PROFILE_NAME.user.key, 1)) {
    if (await fillName("user", facts.user_name)) return;
  }

  if (facts.user_location || facts.user_employer || facts.user_role || facts.family_count) {
    const summary: string[] = [];
    if (facts.user_role) summary.push(`role: ${facts.user_role}`);
    if (facts.user_employer) summary.push(`employer: ${facts.user_employer}`);
    if (facts.user_location) summary.push(`location: ${facts.user_location}`);
    if (facts.family_count) summary.push(`family: ${facts.family_count.n} ${facts.family_count.relation}`);
    void summary;
  }

  // Phase 2 (May 2026) — auto-write durable preferences and biographical
  // events into the Facts DB. Both grok-4 and gpt-5.5 freeze on these:
  // "never greet me in Spanish" reads as command-to-agent → no `remember`
  // call; "my dog passed away" triggers empathy training → no `remember`
  // call. Server-side extraction makes capture model-agnostic.
  //
  // Writes go through saveFactsSmart → memory.retainSmart (NOT writeMemorySafely)
  // because they target the bitemporal Facts DB, not a markdown file. The
  // UNIQUE constraint on (kind, content, entities) handles the no-double-write
  // case if the model ALSO called `remember` this turn. retainSmart adds
  // semantic dedup on top: paraphrased restatements ("likes dark mode" vs
  // "prefers dark mode") are merged/superseded by the resolver rather than
  // piling up as separate rows the way the prior exact-match rememberFact did.
  // See saveFactsSmart for the cost gate (resolver skips the LLM when there's
  // no near-duplicate candidate).
  const found: Extracted[] = [];
  const add = (fact: string, key: string, kind: FactKind, confidence: number, index?: number) => {
    const promotion = promotionFor(fact, "memory:retain", key, confidence, index);
    if (promotion) found.push({ content: fact, what: key.replace(/_/g, " "), kind, confidence, promotion });
  };
  if (facts.preference_rule) add(facts.preference_rule, "preference_rule", "opinion", 0.85);
  if (facts.biographical_event) add(facts.biographical_event, "biographical_event", "experience", 0.9);
  // Named family / close relationships. "my wife's name is X" was
  // hitting Phase 3's long-tail remember() path because the classifier
  // only knew family_count (a number), not names. Capturing relation+
  // name pairs server-side puts these durable identity facts on the
  // same silent path as user_name / user_location. Phrasing puts the
  // name as the @-entity so recallByEntity surfaces the fact later.
  for (const [index, rel] of (facts.relationships ?? []).entries()) add(`@${rel.name} is the user's ${rel.relation}`, "relationships", "world", 0.95, index);
  // Personal affinities — favorites, loves, hates about foods, places,
  // brands, hobbies, etc. The model on its own often skips these because
  // they don't fit the "never X / always Y / I prefer Z" instruction-
  // shape it associates with preference_rule. Verified May 2026:
  // affinity statements like "I love pizza, X is my favorite spot"
  // produced zero remember() calls and zero classifier writes (xAI was
  // bypassing the classifier; both failures lifted now). Kind=opinion
  // because affinities are stable user preferences, conf=0.85 matches
  // preference_rule.
  for (const [index, affinity] of (facts.personal_affinity ?? []).entries()) add(affinity, "personal_affinity", "opinion", 0.85, index);
  // Ongoing states — any durable present-tense fact about the user
  // (current medications, diets, fitness routines, possessions, habits,
  // active projects, learning, living situation, etc). Distinct from
  // biographical_event (point-in-time) because these are present-tense
  // states that should still be true tomorrow. Verified May 2026: model
  // saved "I'm taking <med>" via remember() but skipped "I'm also taking
  // <med2>" two turns later — same shape, different model judgment. The
  // classifier closes the variance. Kind=observation because they're
  // factual statements about the user's current state, conf=0.9 (high —
  // these are explicit user claims about their own life).
  for (const [index, state] of (facts.ongoing_state ?? []).entries()) add(state, "ongoing_state", "observation", 0.9, index);
  await saveFactsSmart(memory, found, heard, saidAt, userMessageId);
}

// Letter prefixes parseFactLine expects (mirrors KIND_PREFIX in
// index-facts-mutate.ts — kept local to avoid a cross-module dep just for a
// 4-entry map). retainSmart parses the bullet back into kind/content/entities,
// so emitting the same `- <prefix>(c=<conf>) <content>` shape rememberFact
// used preserves every existing call site's kind + confidence exactly.
const KIND_LETTER: Record<FactKind, string> = {
  world: "W",
  experience: "E",
  opinion: "O",
  observation: "S",
};

// Route the facts extracted from one message through semantic dedup.
//
// COST: retainSmart's resolver only calls an LLM when findResolverCandidates
// returns ≥1 near-duplicate (same entity, or FTS keyword overlap when there's
// no entity). resolveFact short-circuits to a side-effect-free ADD with zero
// LLM calls when the candidate set is empty — the common case for a genuinely
// new fact. So the added cost is bounded to turns that actually restate
// something already stored, which is exactly when we want the merge. The
// resolver also uses a cheap local model (qwen2.5:3b) at temp 0 / 80 max
// tokens, so even the worst case (several near-dup facts in one turn) is a
// handful of tiny local completions, not a latency cliff. No gating beyond the
// resolver's built-in candidate check was needed.
//
// What of the user's message they hang on and it does not say word for word is
// judged for all of them at once, before the first is saved (owner-judged.ts).
// Errors are logged, not thrown — one bad fact must not abort the rest.
//
// The persisted audit label recall keys its trust rendering off is
// extractedSource's. `sourceMessageId` is the
// user message extracted from: what the agent already saved from it this turn
// is not saved a second time (savedFromMessage). `saidAt` is when it was sent.
async function saveFactsSmart(memory: MemoryIndex, found: readonly Extracted[], heard: boolean, saidAt: number, sourceMessageId?: string): Promise<void> {
  const saves = found.flatMap(({ content, what, kind, confidence, promotion }) => {
    try {
      // The fact is gated, not its bullet: the check for a rule reads how a clause opens.
      const gated = runMemoryGate({
        content: normalizeFactLine(promotion.evidenceContent ?? content),
        source: "auto-extract",
        target: "memory:retain",
        promotion,
      });
      const text = `- ${KIND_LETTER[kind]}(c=${confidence.toFixed(2)}) ${gated}`;
      return [{ what, content, text, sourceFile: extractedSource(promotion, heard), opts: { promotion, sourceMessageId, saidAt } }];
    } catch (e) {
      logger.warn(`[memory] ${kind} write failed: ${(e as Error).message}`);
      return [];
    }
  });
  await memory.askOwnerOfRetained(saves);
  for (const { what, content, text, sourceFile, opts } of saves) {
    try {
      // Logged only when a fact was stored: the resolver may NOOP or be refused,
      // and an "Auto-saved" line then read as a save that never happened.
      const { facts } = await memory.retainSmart(text, sourceFile, 0, opts);
      if (facts.length > 0) logger.info(`[memory] Auto-saved ${what}: ${content}`);
    } catch (e) {
      logger.warn(`[memory] ${what} write failed: ${(e as Error).message}`);
    }
  }
}
