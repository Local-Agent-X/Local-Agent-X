import { createHash } from "node:crypto";
import { normalizeFactLine, splitDeclaredFacts, splitMultiFactBlob } from "./fact-split.js";
import { EXTERNAL_CONTENT_EVIDENCE_RE } from "../external-content-markers.js";
import { sanitizeForMemory } from "../sanitize.js";
import { splitWords, startOfText } from "./text-utils.js";
import { isFoundQuote, isOwnStatement, quotesOfSplitFact, sameWords, type KeptQuote, type OwnerQuote } from "./owner-quote.js";
import { typedRulesIn } from "./conduct-rule.js";

export type MemoryContentOrigin =
  | "user_statement" | "assistant" | "tool_observation"
  | "external" | "import" | "unknown" | "durable_memory";

export interface MemoryPromotionClaims {
  content: string;
  target: string;
  source: string;
  sessionId: string;
  provenance: string;
  confidence: number;
  origin: MemoryContentOrigin;
  evidenceSpan?: string;
  /** The quotes the call gave, and whether each is the user's. Absent or empty when it gave none. */
  quotes?: readonly OwnerQuote[];
  /** Those of them kept beside their facts. Read through keptQuoteOf only. */
  keptQuotes?: readonly KeptQuote[];
  /** The rules for how to treat the user in `content` whose wording they typed
   *  (conduct-rule.ts typedRulesIn). Read through typedRulesOf only. */
  typedRules?: readonly string[];
}

export interface MemoryPromotionCapability { readonly kind: "memory-promotion" }

export interface MemoryPromotionContext {
  origin: MemoryContentOrigin;
  sessionId?: string;
  source?: string;
  target?: string;
  provenance?: string;
  confidence?: number;
  evidenceContent?: string;
  quotes?: readonly OwnerQuote[];
  capability?: MemoryPromotionCapability;
}

export interface MemoryPromotionRequest extends MemoryPromotionClaims {}

const CAPABILITY = Symbol("memory-promotion-capability");
const states = new WeakMap<object, { claims: MemoryPromotionClaims; consumed: boolean }>();

const hash = (content: string): string => createHash("sha256").update(content).digest("hex");

function mint(claims: MemoryPromotionClaims): MemoryPromotionCapability {
  const capability = Object.freeze({ kind: "memory-promotion" as const });
  states.set(capability, { claims: { ...claims }, consumed: false });
  return capability;
}

function backingWords(text: string): string[] {
  const stop = new Set(["the", "a", "an", "to", "that", "this", "my", "me", "i", "user", "please", "remember", "save", "profile", "project", "is", "am", "are", "be", "of", "in", "and", "prefer", "response", "respons", "without", "current", "currently", "tak", "taking"]);
  return splitWords(text, "@").map((word) => word.replace(/^@/, "").replace(/(?:ing|ed|es|s)$/, ""))
    .map((word) => (["hate", "dislik"].includes(word) ? "aversion" : ["love", "lov", "like"].includes(word) ? "affinity" : word))
    .filter((word) => word.length > 1 && !stop.has(word));
}

/** A letter of a script the stop list has no words of (µ and the like belong to none). */
const UNLISTED_LETTER = /[^\P{L}\p{Script=Latin}\p{Script=Common}]/u;

/** The words the stop list cannot judge, one-letter ones included: a Korean or
 *  Chinese word can be one character. */
function unjudgedWords(text: string): string[] {
  return splitWords(text, "@").map((word) => word.replace(/^@/, "")).filter((word) => UNLISTED_LETTER.test(word));
}

/** At least 60% of `proposed`'s words, and every number in it, are in `span`:
 *  the span is about it. It keeps the background pass from saving what its message does
 *  not say, and the rule sweep from taking out what the user asked for; no save gets the
 *  user's label or their protection by it. A word the stop list cannot judge must itself be in
 *  `span`: "मैं … में हूँ और … हूँ" alone is 60% of a sentence about another city. */
export function supportedBy(span: string, proposed: string): boolean {
  const evidence = new Set(backingWords(span));
  const claims = backingWords(proposed);
  if (claims.length === 0) return false;
  if (proposed.match(/\p{Nd}+/gu)?.some((number) => !span.includes(number))) return false;
  const given = new Set(unjudgedWords(span));
  if (unjudgedWords(proposed).some((word) => !given.has(word))) return false;
  return claims.filter((word) => evidence.has(word)).length / claims.length >= 0.6;
}

/** The promotion of a fact taken from the user's message with nobody asking for it: only
 *  with a span of the message that is about it. It is the user's own statement when its
 *  text is one of the `quotes` found, or, where none were looked for, the span itself. */
export function createUserEvidenceCapability(input: Omit<MemoryPromotionClaims, "origin"> & { userMessage: string; evidenceSpan: string }): MemoryPromotionCapability {
  if (!input.evidenceSpan || !input.userMessage.includes(input.evidenceSpan)) {
    throw new Error("supporting user span is not present in the current user turn");
  }
  if (!supportedBy(input.evidenceSpan, input.content)) {
    throw new Error("proposed memory is not supported by the current user span");
  }
  // A chat that read outside content gives nothing the user's label.
  const own = !input.source.endsWith(TAINTED_SOURCE_SUFFIX)
    && (input.quotes ? isOwnStatement(input.content, input.quotes) : sameWords(input.content, input.evidenceSpan));
  return mint({ ...input, origin: own ? "user_statement" : "assistant" });
}

const TYPED_COPY_MAX = 300;

/**
 * The daily log's "User:" line for a turn, and the promotion that lets it be
 * written. The line carries the user's label because it is a copy of what they
 * typed, made here: the caller gives the typed text and gets the line back, and
 * cannot give a line. No model wrote it, so no words are compared.
 * The promotion names no `evidenceContent` and no `target`, so the gate checks
 * the text and the file being written: only this copy, only in the daily log.
 * Null when the write's own cleaning (sanitizeForMemory) leaves nothing of the
 * copy: blanks, or characters nobody can see. For MemoryManager's turn only
 * (promotion-gate.typed-log-line.test.ts lists who may name it).
 */
export function copyTypedLogLine(turn: { typed: string; log: { getDailyLogPath(): string }; sessionId: string }): { content: string; promotion: MemoryPromotionContext } | null {
  const copy = startOfText(turn.typed, TYPED_COPY_MAX).replace(/\n/g, " ");
  if (!sanitizeForMemory(copy)) return null;
  const content = `User: ${copy}`;
  const label = {
    sessionId: turn.sessionId, source: "persist-turn",
    origin: "user_statement" as const, provenance: "user_statement", confidence: 1,
  };
  return { content, promotion: { ...label, capability: mint({ ...label, content, typedRules: typedRulesIn(content, () => true), target: turn.log.getDailyLogPath() }) } };
}

export function createInternalMemoryCapability(claims: Omit<MemoryPromotionClaims, "origin">): MemoryPromotionCapability {
  return mint({ ...claims, origin: "durable_memory" });
}

export function createInternalMemoryContext(
  content: string,
  target: string,
  source: string,
  sessionId = "internal",
  typedRules?: readonly string[],
): MemoryPromotionContext {
  const provenance = "durable_memory";
  const confidence = 1;
  const capability = createInternalMemoryCapability({ content, target, source, sessionId, provenance, confidence, typedRules });
  return { origin: "durable_memory", capability, evidenceContent: content, target, source, sessionId, provenance, confidence };
}

export function createImportedMemoryContext(
  content: string,
  target: string,
  source: string,
  sessionId: string,
): MemoryPromotionContext {
  const provenance = "import";
  const confidence = 1;
  const capability = mint({ content, target, source, sessionId, provenance, confidence, origin: "import" });
  return { origin: "import", capability, evidenceContent: content, target, source, sessionId, provenance, confidence };
}

export function assertMemoryPromotionCapability(
  capability: MemoryPromotionCapability | undefined,
  expected: Omit<MemoryPromotionClaims, "evidenceSpan">,
  consume = true,
): void {
  const state = capability ? states.get(capability) : undefined;
  // Two distinct failures, two distinct messages: a MISSING capability means
  // the approval-phase stamp never reached the sink (dispatch plumbing bug —
  // e.g. an arg clone dropping the symbol), while mismatched CLAIMS mean the
  // gate and the sink computed different provenance/confidence/target for the
  // same write (policy-twin divergence). Conflating them cost days of
  // diagnosis when retry-call cloning broke every memory write in Jul 2026.
  if (!state) {
    throw new Error(
      "memory promotion capability required but none is attached — the approval-phase stamp was lost between gate and sink (dispatch plumbing bug), or the caller never minted one",
    );
  }
  const claims = state.claims;
  const matches = hash(claims.content) === hash(expected.content)
    && claims.target === expected.target
    && claims.source === expected.source
    && claims.sessionId === expected.sessionId
    && claims.provenance === expected.provenance
    && claims.confidence === expected.confidence
    && claims.origin === expected.origin;
  if (!matches) {
    throw new Error(
      "memory promotion capability claims do not match this write — gate and sink disagree on content/target/source/session/provenance/confidence/origin",
    );
  }
  if (consume && state.consumed) throw new Error("memory promotion capability has already been consumed");
  if (consume) state.consumed = true;
}

/** Split a batched `remember` promotion into per-fact contexts.
 *
 *  The parent capability is verified and CONSUMED through the same
 *  assertMemoryPromotionCapability the sinks use (one consumption per
 *  remember call, like the single-fact path). The facts are then re-derived
 *  from the STAMPED claims content by a canonical splitter — never taken
 *  from the caller — so a child can only ever cover a trusted-code
 *  transformation of what was stamped. Each child copies the parent's claims
 *  with content = one fact, single-consume at the sink like any other.
 *
 *  `declaredAtomic` picks the splitter (see fact-split.ts for why the two
 *  paths must differ). It rides the same args the capability was stamped
 *  over, so a mismatched flag implies mismatched content — already blocked
 *  by the hash check above. */
export function splitBatchPromotionContext(
  context: MemoryPromotionContext,
  declaredAtomic: boolean,
): { facts: string[]; contexts: MemoryPromotionContext[] } {
  assertMemoryPromotionCapability(context.capability, {
    content: context.evidenceContent ?? "",
    target: context.target ?? "",
    source: context.source ?? "unknown",
    sessionId: context.sessionId ?? "default",
    provenance: context.provenance ?? "unknown",
    confidence: context.confidence ?? 0,
    origin: context.origin,
  }, true);
  const claims = states.get(context.capability!)!.claims;
  const facts = declaredAtomic ? splitDeclaredFacts(claims.content) : splitMultiFactBlob(claims.content);
  return {
    facts,
    contexts: facts.map((fact) => {
      const quotes = claims.quotes && { quotes: quotesOfSplitFact(claims.quotes, fact, declaredAtomic) };
      const child = asJudged({
        ...claims, content: fact, ...quotes, keptQuotes: quotesOfSplitFact(claims.keptQuotes ?? [], fact, declaredAtomic),
        typedRules: claims.typedRules?.filter((rule) => fact.includes(rule)),
      });
      return { ...context, evidenceContent: fact, ...quotes, origin: child.origin, source: child.source, capability: mint(child) };
    }),
  };
}

function factMetadata(args: Record<string, unknown>): { provenance: string; confidence: number } {
  // Normalize exactly like the fact-tool sinks (parseProvenance in
  // memory/tools/facts.ts): an off-enum provenance falls back to "inference".
  // The sinks verify these claims against their own recomputation, so any
  // divergence here bricks the write with a claims mismatch.
  const raw = String(args.provenance || "inference");
  const declared = ["user_statement", "tool_observation", "inference"].includes(raw) ? raw : "inference";
  const cap = declared === "user_statement" ? 1 : 0.6;
  const requested = args.confidence == null ? cap : Number(args.confidence);
  return {
    provenance: `model-declared:${declared}`,
    confidence: Math.min(Number.isFinite(requested) ? requested : cap, cap),
  };
}

/** Canonical normalization of a `remember` facts[] batch into the single
 *  string the promotion capability is hashed over. The stamp (here, at the
 *  dispatch approval phase) and the sink (memory/tools/facts.ts) both derive
 *  it through THIS function, so hash and write can never diverge. */
export function joinFactsForPromotion(facts: unknown[]): string {
  return facts.map((fact) => normalizeFactLine(fact as string)).filter(Boolean).join("\n");
}

/**
 * What a `remember` call saves: the text the approval stamp covers and whether
 * it is a declared list (facts[], one item per line) or one `content` string
 * (split by the tool only if it reads as several facts). The approval phase and
 * the tool both read it here, so they cannot disagree about which was given.
 *
 * Models that fill every argument send the one they did not mean empty: a dream
 * on a strict-schema model (2026-11-02) sent `facts: []` beside its content,
 * which saved nothing and answered "content is required", and the same sentence
 * in both, which was refused as "not both" — 62 calls in one run. An empty or
 * blank facts[] is therefore not given, content that repeats one of the facts
 * adds nothing, and content that differs is one more fact of the same call.
 */
export function rememberRequestOf(args: Record<string, unknown>): { text: string; declared: boolean } {
  const content = String(args.content || "").trim();
  const items = Array.isArray(args.facts)
    ? args.facts.filter((fact): fact is string => typeof fact === "string").map(normalizeFactLine).filter(Boolean)
    : [];
  if (items.length === 0) return { text: content, declared: false };
  const lead = normalizeFactLine(content);
  return { text: joinFactsForPromotion(lead && !items.includes(lead) ? [lead, ...items] : items), declared: true };
}

/** Where memory_set_user_field writes: the user's profile, or (profile "identity") the
 *  agent's own. The tool and the request it is checked against both read it here, so
 *  the target a write was allowed for is the one it lands in. */
export function profileFieldTarget(args: Record<string, unknown>): string {
  return args.profile === "identity" ? "memory:profile:identity-field" : "memory:profile:user-field";
}

/** What a call of a covered tool saves, and where; null for any other tool. */
function savedText(toolName: string, args: Record<string, unknown>): { content: string; target: string } | null {
  let content = "";
  let target = "";
  if (toolName === "remember") {
    // Batched saves arrive as facts[]; the capability covers the whole batch.
    content = rememberRequestOf(args).text;
    target = "memory:retain";
  }
  else if (toolName === "update_fact") { content = String(args.content || "").trim(); target = `memory:update:${String(args.query || "").trim()}`; }
  else if (toolName === "memory_save") { content = String(args.content || ""); target = "memory:daily-log"; }
  else if (toolName === "memory_set_user_field") { content = `${String(args.field || "").trim()}: ${String(args.value || "").trim()}`; target = profileFieldTarget(args); }
  else if (toolName === "memory_update_profile") { content = String(args.content || ""); target = `memory:profile:${String(args.file || "unknown")}`; }
  else if (toolName === "project_brief_update") { content = String(args.content || "").trim(); target = "memory:project-brief"; }
  else if (toolName === "agent_note") { content = String(args.note || "").trim(); target = "memory:agent-notes"; }
  else if (toolName === "project_create") { content = String(args.summary || "").trim(); target = "memory:project-brief"; }
  else return null;
  return { content, target };
}

/** Whether the gate covers this tool: its calls save to memory. */
export function savesToMemory(toolName: string): boolean {
  return savedText(toolName, {}) !== null;
}

export function describeMemoryPromotionRequest(
  toolName: string,
  args: Record<string, unknown>,
  sessionId: string,
): MemoryPromotionRequest | null {
  const saved = savedText(toolName, args);
  if (!saved?.content.trim()) return null;
  const metadata = factMetadata(args);
  return { ...saved, sessionId, source: `model-tool:${toolName}`, ...metadata, origin: "assistant" };
}

/** Plain-English name for a promotion target, for the approval card. The raw
 *  target ("memory:daily-log", "memory:profile:user-field") is an internal
 *  routing key; a person approving the write needs to know WHERE it lands. */
function friendlyTarget(target: string): string {
  if (target === "memory:daily-log") return "your daily activity log";
  if (target === "memory:retain" || target.startsWith("memory:update:")) return "your long-term memory";
  if (target === "memory:project-brief") return "the project brief";
  if (target === "memory:agent-notes") return "this agent's own notes";
  if (target.startsWith("memory:profile")) return "your saved profile";
  return "long-term memory";
}

/** How much of what is being saved the card shows: all of it, short of a
 *  runaway. The person approving must read what they approve; cutting each
 *  item at 120 characters and showing three of them left the owner approving
 *  text he could not see (2026-11-29). */
const SHOWN_CHARS_MAX = 12_000;

function shownWhole(text: string): string {
  return text.length > SHOWN_CHARS_MAX ? `${text.slice(0, SHOWN_CHARS_MAX)}\n…(${text.length - SHOWN_CHARS_MAX} more characters, in "args" below)` : text;
}

/** Why the card is asking at all, when the chat read something from outside:
 *  without it the card reads as a random interruption. In a personal agent's
 *  chat, where to stop being asked about a site it works on every day. */
function whyAsking(readFrom: readonly string[], inAgentChat: boolean): string {
  if (readFrom.length === 0) return "";
  const named = readFrom.join(", ");
  return `\n\nI'm asking because this chat read ${named}. After a chat reads outside content, it needs your OK to save ` +
    "to memory: a page could slip in text dressed up as a note." +
    (inAgentChat ? " If this agent works on a site you trust, add it under Trusted sites in the agent's settings and it will not ask about that site again." : "");
}

/** The approval-card question a non-engineer can actually act on: says what is
 *  being saved and where, in plain language, with the content quoted, and why
 *  it is asking when the chat read outside content (`readFrom`, the sites or
 *  sources, data-lineage/external.ts externalSourcesOf). Replaces the old
 *  "Promote this exact model-originated content… Source=…; target=…" wording
 *  that read as jargon to everyone but its author. */
export function describePromotionForHuman(promotion: MemoryPromotionClaims, readFrom: readonly string[] = [], inAgentChat = false): string {
  const why = whyAsking(readFrom, inAgentChat);
  // An agent's note is one piece of writing (a heading, numbered steps): shown
  // as written, line breaks and all, never cut into "facts".
  // Yes covers the agent's later notes in this chat (agent-note-chat-grant.ts),
  // so the card says so before the user answers.
  if (promotion.target === "memory:agent-notes") {
    const once = inAgentChat ? "\n\nYes also lets this agent save its other notes in this chat without asking again." : "";
    return `Save this to ${friendlyTarget(promotion.target)} so I can use it in future chats?\n\n${shownWhole(promotion.content.trim())}` + why + once;
  }
  // Batched remember: one capability covers several facts (one per line).
  // A human approving 25 facts must SEE all 25, each in full. Same line→fact
  // reading the batch sink uses, so the count is what lands.
  const lines = splitDeclaredFacts(promotion.content);
  if (lines.length > 1) {
    return `Save these ${lines.length} facts to ${friendlyTarget(promotion.target)} so I can use them in future chats?\n\n` +
      shownWhole(lines.map((line) => `• ${line}`).join("\n")) + why;
  }
  const oneLine = promotion.content.trim().replace(/\s+/g, " ");
  return `Save this to ${friendlyTarget(promotion.target)} so I can use it in future chats?\n\n“${shownWhole(oneLine)}”` + why;
}

const UNTRUSTED_MARKERS = EXTERNAL_CONTENT_EVIDENCE_RE;

/** A row's scannable text — string content as-is, structured content serialized. */
function rowText(row: unknown): string {
  const content = (row as { content?: unknown }).content;
  return typeof content === "string" ? content : JSON.stringify(content ?? "");
}

/** Any row carries an untrusted-content marker. No last-user-row anchor (unlike
 *  cleanTurnForModelSelfSave): a mid-turn user row — inject-drain commits injects
 *  as plain user rows — cannot shift the window past a marked tool result. For
 *  callers holding the turn's OWN rows exactly (end-of-turn, from persist time). */
export function rowsContainUntrustedMarker(rows: readonly unknown[]): boolean {
  return rows.some((row) => UNTRUSTED_MARKERS.test(rowText(row)));
}

/** Whether all a request saves is the user's own statement: its text, or each fact of a
 *  list, is a quote found of them. They typed it, so nothing from outside is in it. */
export function savesOwnStatements({ content, quotes = [] }: MemoryPromotionRequest): boolean {
  return isOwnStatement(content, quotes) || splitDeclaredFacts(content).every((fact) => isOwnStatement(fact, quotesOfSplitFact(quotes, fact, true)));
}

// Turn-level guard for silent model self-save. The session-level taint flag
// (hasExternalIngestion) is sticky across the whole session, but a single turn
// can carry untrusted content BEFORE that flag is set — an external-marker
// wrapper injected into the user span or into a tool result the model may now
// be paraphrasing. Scan the newest user-role row, whoever wrote it, and
// everything after it for the markers; a clean local tool result does NOT block
// the save — on a clean session there is no off-box content to launder.
export function cleanTurnForModelSelfSave(priorMessages: unknown[] | undefined): boolean {
  const from = (priorMessages ?? []).findLastIndex((row) => {
    const { role, content } = row as { role?: string; content?: unknown };
    return role === "user" && typeof content === "string";
  });
  return from < 0 || !rowsContainUntrustedMarker(priorMessages!.slice(from));
}

export const CLEAN_SELF_SOURCE_SUFFIX = ":clean-self";

/**
 * Whose words a save let through on a clean session is kept as: the one place the
 * label is decided. The user's own statement only when its text is a quote found of
 * them; the model's otherwise, whatever it declared. Asked again for each fact of a
 * save, since one may be theirs and the next not. Any other save keeps its origin: one
 * from a chat that read outside content, or one approved on a card, is not theirs by it.
 */
function asJudged(claims: MemoryPromotionClaims): MemoryPromotionClaims {
  const clean = claims.source.endsWith(CLEAN_SELF_SOURCE_SUFFIX);
  if (!clean && claims.origin !== "user_statement") return claims;
  const source = clean ? claims.source.slice(0, -CLEAN_SELF_SOURCE_SUFFIX.length) : claims.source;
  return isOwnStatement(claims.content, claims.quotes)
    ? { ...claims, source, origin: "user_statement" }
    : { ...claims, source: `${source}${CLEAN_SELF_SOURCE_SUFFIX}`, origin: "assistant" };
}

// A clean session (no external ingestion this turn) is the only place the model
// may promote its OWN reasoning without a human click — there is no untrusted
// off-box content that could be laundered into the saved text. The distinct
// `:clean-self` source suffix keeps the audit trail honest: this was
// auto-allowed on a clean session, NOT human-approved. What is the user's own
// statement in it is theirs, not the model's (asJudged).
export function stampCleanModelPromotion(args: Record<string, unknown>, request: MemoryPromotionRequest): void {
  const capability = mint(asJudged({ ...request, source: `${request.source}${CLEAN_SELF_SOURCE_SUFFIX}`, origin: "assistant" }));
  Object.defineProperty(args, CAPABILITY, { value: capability, enumerable: false });
}

export const TRUSTED_SITE_SOURCE_SUFFIX = ":trusted-site";

// A personal agent's session that read only sites its user trusts it to learn
// from (agents/personal-trusted-sites.ts) saves without a card: the user
// vouched for those sites ahead of time, for this agent. The distinct suffix
// keeps the audit trail honest: allowed by the trust list, not clicked.
export function stampTrustedSitePromotion(args: Record<string, unknown>, request: MemoryPromotionRequest): void {
  const capability = mint({ ...request, source: `${request.source}${TRUSTED_SITE_SOURCE_SUFFIX}`, origin: "assistant" });
  Object.defineProperty(args, CAPABILITY, { value: capability, enumerable: false });
}

const AGENT_OWN_NOTES_SOURCE_SUFFIX = ":agent-own-notes";

// A personal agent keeping its own notes, which it does without asking by
// default (agents/types.ts notesAskFirst): only its own notes target, and only
// while its session has read no planted-looking instruction (the caller's
// check). The suffix keeps the audit trail honest: allowed by the agent's
// setting, not clicked.
export function stampAgentOwnNotesPromotion(args: Record<string, unknown>, request: MemoryPromotionRequest): void {
  const capability = mint({ ...request, source: `${request.source}${AGENT_OWN_NOTES_SOURCE_SUFFIX}`, origin: "assistant" });
  Object.defineProperty(args, CAPABILITY, { value: capability, enumerable: false });
}

export function stampApprovedMemoryPromotion(args: Record<string, unknown>, request: MemoryPromotionRequest, grantId: string): void {
  const capability = mint({ ...request, source: `${request.source}:approval:${grantId}`, origin: "assistant" });
  Object.defineProperty(args, CAPABILITY, { value: capability, enumerable: false });
}

export const TAINTED_SOURCE_SUFFIX = ":tainted-external";

// Only the Facts DB can carry per-row provenance to recall time, so only
// fact-DB targets are eligible for the silent tainted-write path. Profile
// files / project briefs / the daily log render under trust labels that
// per-item provenance cannot correct — a tainted write there WOULD launder,
// so those targets stay on interactive approval.
export function isFactDbPromotion(request: MemoryPromotionRequest): boolean {
  return request.target === "memory:retain" || request.target.startsWith("memory:update:");
}

// Flood guard for the silent tainted-write path: an injected page that tells
// the model to spam `remember` gets a hard per-session ceiling instead of an
// unbounded write channel. Dedupe in retain() already rejects exact repeats;
// this bounds distinct junk. In-memory and session-lifetime, like the
// ingestion mark itself.
export const TAINTED_PROMOTION_QUOTA = 25;
const taintedWriteCounts = new Map<string, number>();

export function taintedPromotionQuotaExhausted(sessionId: string): boolean {
  return (taintedWriteCounts.get(sessionId) ?? 0) >= TAINTED_PROMOTION_QUOTA;
}

/** Test hook — quota state is per-session and process-lifetime, like clearExternalIngestion. */
export function clearTaintedPromotionQuota(sessionId: string): void {
  taintedWriteCounts.delete(sessionId);
}

// A promotion from a session that has ingested off-box content proceeds
// WITHOUT a human click — but permanently second-class: the `:tainted-external`
// source suffix survives into the persisted fact's source_file, and recall
// renders it under an untrusted label (fact-provenance-label.ts). The
// invariant this preserves: content never GAINS trust by passing through
// memory — a web-tainted save is recalled no more trusted than the page it
// may have been laundered from, so there is no trust promotion for a human
// to gate.
export function stampTaintedModelPromotion(args: Record<string, unknown>, request: MemoryPromotionRequest): void {
  const capability = mint({ ...request, source: `${request.source}${TAINTED_SOURCE_SUFFIX}`, origin: "assistant" });
  Object.defineProperty(args, CAPABILITY, { value: capability, enumerable: false });
  taintedWriteCounts.set(request.sessionId, (taintedWriteCounts.get(request.sessionId) ?? 0) + 1);
}

export function promotionContextFromToolArgs(args: Record<string, unknown>, request: {
  content: string; target: string; source: string; sessionId?: string; provenance?: string; confidence?: number;
}): MemoryPromotionContext {
  const capability = (args as Record<PropertyKey, unknown>)[CAPABILITY] as MemoryPromotionCapability | undefined;
  const state = capability ? states.get(capability) : undefined;
  return {
    ...request,
    origin: state?.claims.origin ?? "unknown",
    capability,
    evidenceContent: request.content,
    source: state?.claims.source ?? request.source,
    provenance: state?.claims.provenance ?? request.provenance ?? "unknown",
    confidence: state?.claims.confidence ?? request.confidence ?? 0,
    ...(state?.claims.quotes ? { quotes: state.claims.quotes } : {}),
  };
}

// What a save's approval recorded about it, read from what was minted and never from
// the context's own fields.

const claimsOf = (context: MemoryPromotionContext | undefined) => (context?.capability ? states.get(context.capability)?.claims : undefined);

/** Whose words a capability was minted for a save as. */
export const mintedOrigin = (capability: MemoryPromotionCapability): MemoryContentOrigin => states.get(capability)?.claims.origin ?? "unknown";

/** The user's words to keep beside the one fact saved under `context`. */
export const keptQuoteOf = (context?: MemoryPromotionContext): KeptQuote | null => claimsOf(context)?.keptQuotes?.[0] ?? null;

/** Whether the user's record bears out a quote given for this save, or a rule in it,
 *  which is what gives a fact their protection, whatever its label. */
export const hasFoundQuote = (context?: MemoryPromotionContext): boolean => typedRulesOf(context).length > 0 || (claimsOf(context)?.quotes?.some(isFoundQuote) ?? false);

/** The rules for how to treat the user this save may hold: those they typed. */
export const typedRulesOf = (context?: MemoryPromotionContext): readonly string[] => claimsOf(context)?.typedRules ?? [];

export function assertMemoryPromotionAllowed(content: string, target: string, context?: MemoryPromotionContext, consume = true): void {
  assertMemoryPromotionCapability(context?.capability, {
    content: context?.evidenceContent ?? content,
    target: context?.target ?? target,
    source: context?.source ?? "unknown",
    sessionId: context?.sessionId ?? "default",
    provenance: context?.provenance ?? "unknown",
    confidence: context?.confidence ?? 0,
    origin: context?.origin ?? "unknown",
  }, consume);
}
