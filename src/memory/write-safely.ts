/**
 * Single safety gate for every memory write (audit finding F5).
 *
 * Pipeline (every call, every time):
 *   normalize → checkMemoryTaint(threshold) → sanitizeForMemory
 *   → redactKnownSecrets → redact(shape catalog) → write
 *
 * Callers may RAISE threshold (less strict) but cannot skip the chain.
 *
 * Soak: LAX_MEMORY_WRITE_AUDIT=1 turns blocks into log-only entries
 * under logs/memory-write-audit.log so we can eyeball would-have-blocks
 * before flipping enforcement on by default.
 */
import {
  appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  checkMemoryTaint,
  normalizeHomoglyphs,
  redactKnownSecrets,
  sanitizeForMemory,
  stripControlChars,
} from "../sanitize.js";
import { MEMORY_BLOCK_CUMULATIVE } from "../injection-patterns.js";
import { redact } from "../security/secrets/index.js";
import { redactString } from "../ops/redactor.js";
import { createLogger } from "../logger.js";
import { atomicWriteFileSync } from "./utils.js";
import { PERSONALITY_FILES } from "./personality.js";
import { noteProfileSources } from "./profile-sources.js";
import { newConductRule } from "./conduct-rule.js";
import { agentLogText } from "./agent-log-line.js";
import type { MemoryIndex } from "./index-core.js";
import {
  assertMemoryPromotionAllowed,
  createInternalMemoryContext,
  typedRulesOf,
  type MemoryPromotionContext,
} from "./promotion-gate.js";

const logger = createLogger("memory.write-safely");

// Narrative-profile files (USER/IDENTITY/HEART) are size-capped on EVERY
// overwrite here — the single write gate — so no writer can balloon them.
// auto-extract and sync bypassed the per-tool cap and let USER.md accrete
// duplicate blocks to 12KB. The cap is a hard backstop that SURFACES an
// over-limit (callers catch MemoryWriteBlocked) instead of growing silently.
// Dedup/merge deliberately stays in the writers that emit conforming bullet
// markdown (end-of-turn, memory_update_profile) — running the bullet-dedup
// here would strip the free-form prose HEART/IDENTITY and ad-hoc writes carry.
export const MAX_PROFILE_CHARS = 8000;

export type MemoryWriteSource =
  | "tool"
  | "eot"
  | "auto-extract"
  | "sync"
  | "personality";

export interface MemoryWriteParams {
  content: string;
  source: MemoryWriteSource;
  /** Absolute file path being written; used for routing + audit records. */
  target: string;
  /** Block when injection score ≥ threshold. Defaults to MEMORY_BLOCK_CUMULATIVE (0.3). */
  threshold?: number;
  mode?: "append" | "overwrite";
  promotion?: MemoryPromotionContext;
  /** The store holds the assistant's own working rules on purpose (a tool
   *  lesson, an agent's notes, a project brief), not facts about the user, so
   *  a rule in it is not checked as a stance on the user (conduct-rule.ts). */
  assistantRules?: true;
}

export class MemoryWriteBlocked extends Error {
  readonly reason: string;
  readonly injectionScore: number;
  readonly source: MemoryWriteSource;
  readonly target: string;
  constructor(opts: {
    reason: string;
    injectionScore: number;
    source: MemoryWriteSource;
    target: string;
  }) {
    super(
      `Memory write blocked (${opts.source} → ${opts.target}): ${opts.reason}`,
    );
    this.name = "MemoryWriteBlocked";
    this.reason = opts.reason;
    this.injectionScore = opts.injectionScore;
    this.source = opts.source;
    this.target = opts.target;
  }
}

// One source of truth: the memory-write gate blocks at the same cumulative
// score checkMemoryTaint uses (MEMORY_BLOCK_CUMULATIVE, currently 0.3, owned by
// injection-patterns.ts). Don't fork a divergent literal here.
const DEFAULT_THRESHOLD = MEMORY_BLOCK_CUMULATIVE;
const auditMode = (): boolean => process.env.LAX_MEMORY_WRITE_AUDIT === "1";

// ── Write clock ──
//
// In-memory monotonic clock over memory writes that actually landed, tracked
// per source. Post-turn machinery (extraction-coalescer) asks "has a
// main-agent ('tool') write happened since tick X?" to avoid re-curating a
// profile the agent just curated itself. Blocked writes (MemoryWriteBlocked)
// never tick — only content that reached disk counts. Process-local; resets
// on restart (a stale cursor after restart is benign — one extra or skipped
// end-of-turn pass, self-correcting).

let writeTick = 0;
const lastTickBySource = new Map<MemoryWriteSource, number>();

function noteWrite(source: MemoryWriteSource): void {
  writeTick += 1;
  lastTickBySource.set(source, writeTick);
}

/** Current global write-clock tick (0 = no memory writes this process). */
export function getMemoryWriteTick(): number {
  return writeTick;
}

/** Tick of the last landed write from `source` (0 = none this process). */
export function getLastWriteTick(source: MemoryWriteSource): number {
  return lastTickBySource.get(source) ?? 0;
}

/** Write content to a memory file after the full safety chain. */
export function writeMemorySafely(params: MemoryWriteParams): void {
  const sanitized = applyGateChain({
    content: params.content,
    source: params.source,
    target: params.target,
    threshold: params.threshold,
    promotion: params.promotion,
    assistantRules: params.assistantRules,
  });
  const mode = params.mode ?? "overwrite";
  if (mode === "append") {
    appendFileSync(params.target, sanitized, "utf-8");
    noteWrite(params.source);
    return;
  }

  // Cap profile files on every overwrite, whichever writer called us. Read
  // PERSONALITY_FILES at call time (not module load) — write-safely and
  // personality import each other, so the binding is only safe to touch once
  // both modules have finished evaluating.
  const isProfile = Object.values(PERSONALITY_FILES).includes(basename(params.target));
  if (isProfile && sanitized.length > MAX_PROFILE_CHARS) {
    throw new MemoryWriteBlocked({
      reason: `${basename(params.target)} would be ${sanitized.length}/${MAX_PROFILE_CHARS} chars — consolidate it before adding more`,
      injectionScore: 0,
      source: params.source,
      target: params.target,
    });
  }

  // A profile line keeps where it came from (profile-sources.ts).
  const before = isProfile && existsSync(params.target) ? readFileSync(params.target, "utf-8") : "";
  snapshotBeforeOverwrite(params.target, sanitized);
  atomicWriteFileSync(params.target, sanitized);
  if (isProfile) noteProfileSources({ target: params.target, before, after: sanitized, writer: params.source, promotion: params.promotion });
  noteWrite(params.source);
}

// ── Overwrite history ──
//
// atomicWriteFileSync protects against crash-corruption, not bad content:
// a bungled profile rewrite or dedupe pass used to be unrecoverable because
// ~/.lax/memory is deliberately untracked. Every overwrite through this gate
// first copies the old version into a sibling `.history/` dir (dot-dirs are
// skipped by listMemoryFiles, so snapshots never index). Restore = copy the
// snapshot back. Local-only; nothing syncs or pushes.

const HISTORY_DIR = ".history";
const HISTORY_KEEP = 20;

function snapshotBeforeOverwrite(target: string, incoming: string): void {
  try {
    if (!existsSync(target)) return;
    const prev = readFileSync(target, "utf-8");
    if (!prev.trim() || prev === incoming) return;
    const dir = join(dirname(target), HISTORY_DIR);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const name = basename(target);
    // ISO stamp with ms — lexicographic order == chronological order.
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    writeFileSync(join(dir, `${name}.${stamp}`), prev, "utf-8");
    const snapshots = readdirSync(dir).filter((f) => f.startsWith(`${name}.`)).sort();
    for (const f of snapshots.slice(0, Math.max(0, snapshots.length - HISTORY_KEEP))) {
      try { unlinkSync(join(dir, f)); } catch {}
    }
  } catch (e) {
    // History is a safety net, never a write blocker.
    logger.warn(`history snapshot failed for ${target}: ${(e as Error).message}`);
  }
}

/** Rewrite a memory file that only loses text (conduct-rule-sweep.ts takes
 *  rules out), keeping the old version in `.history/`. Nothing is added, so
 *  there is nothing for the gate chain to check. */
export function rewriteMemoryFileKeepingHistory(target: string, content: string): void {
  snapshotBeforeOverwrite(target, content);
  atomicWriteFileSync(target, content);
}

/**
 * Never lose a fact a profile write couldn't fit. Called by the UNATTENDED
 * profile writers (end-of-turn, auto-extract) once dedupe + compaction have
 * both failed to make room under MAX_PROFILE_CHARS — those callers have no
 * model turn left to hand a MemoryWriteBlocked to, so the old behavior was to
 * drop the content with a log line and nothing recoverable. Routes it to the
 * daily log instead (uncapped, already searchable via memory_search).
 *
 * Not for the model-tool-call writers (memory_update_profile,
 * memory_set_user_field): those already surface the cap to the model
 * synchronously in the same turn, which is a strictly better outcome (the
 * model can retry) than parking the content here.
 */
export function appendProfileOverflow(opts: {
  memory: MemoryIndex;
  /** Full path of the profile file the content couldn't fit into. */
  target: string;
  content: string;
  source: MemoryWriteSource;
  sessionId: string;
  reason: string;
  promotion?: MemoryPromotionContext;
}): void {
  logger.warn(
    `${basename(opts.target)} would exceed ${MAX_PROFILE_CHARS} chars (${opts.reason}) — ` +
    `routing new content to the daily log instead of dropping it`,
  );
  try {
    appendAgentLogEntry({
      memory: opts.memory,
      content: `[${basename(opts.target)} overflow] ${opts.content}`,
      source: opts.source,
      sessionId: opts.sessionId,
      promotion: opts.promotion,
    });
  } catch (e) {
    // Nobody is there to retry it, so what is lost is said here, whoever called.
    logger.warn(`${basename(opts.target)} overflow was not kept: ${(e as Error).message}`);
    throw e;
  }
}

/** Append text a model wrote to today's log, written as the agent's
 *  (agent-log-line.ts). False when nothing readable is left of it. The check for a
 *  rule reads how a line opens, so it judges the text as the model gave it, and not
 *  again once its lines are one; every other check runs on what is stored too. */
export function appendAgentLogEntry(opts: {
  memory: MemoryIndex; content: string; source: MemoryWriteSource; sessionId?: string; promotion?: MemoryPromotionContext;
}): boolean {
  const { content, source, promotion } = opts;
  const target = opts.memory.getDailyLogPath();
  const given = sanitizedToTheEnd(runMemoryGate({ content, source, target, promotion }));
  // The log takes no such rule in the user's words either.
  assertNoConductRule({ content: given, source, target, noRules: true });
  const text = agentLogText(given);
  if (!text) return false;
  writeDailyLog({ ...opts, content: text }, true);
  return true;
}

/** sanitizeForMemory until it takes nothing more out. One pass over a tag inside a
 *  tag leaves a whole one, and the next pass, after the text was put in the agent's
 *  form, would join what stood around it. Each pass that changes it uses up a mark. */
function sanitizedToTheEnd(text: string): string {
  for (let before = text; ; before = text) {
    text = sanitizeForMemory(before);
    if (text === before) return text;
  }
}

/** Append to today's daily log via MemoryIndex (keeps markDirty + reindex). */
export function appendToDailyLogSafely(opts: {
  memory: MemoryIndex;
  content: string;
  source: MemoryWriteSource;
  sessionId?: string;
  threshold?: number;
  promotion?: MemoryPromotionContext;
}): void {
  writeDailyLog(opts, false);
}

/** Hand-offs to appendDailyLog, which gates again, of text already judged for rules. */
const ruleJudgedHandoffs = new WeakSet<MemoryPromotionContext>();

function writeDailyLog(opts: Parameters<typeof appendToDailyLogSafely>[0], ruleJudged: boolean): void {
  const target = opts.memory.getDailyLogPath();
  const sanitized = applyGateChain({
    content: opts.content, source: opts.source, target, threshold: opts.threshold, promotion: opts.promotion, ruleJudged,
  });
  // The second gate judges the text as cleaned, by the same rules the user typed.
  const handoff = createInternalMemoryContext(sanitized, target, "daily-log-gated-handoff", undefined, typedRulesOf(opts.promotion));
  if (ruleJudged) ruleJudgedHandoffs.add(handoff);
  opts.memory.appendDailyLog(sanitized, opts.sessionId, opts.source, handoff);
  noteWrite(opts.source);
}

/**
 * Gate-only — for sinks that aren't a file write (e.g. memory.retain
 * stores facts in the DB). Returns sanitized content or throws.
 */
export function runMemoryGate(opts: {
  content: string;
  source: MemoryWriteSource;
  target: string;
  threshold?: number;
  promotion?: MemoryPromotionContext;
  assistantRules?: true;
}): string {
  return applyGateChain({ ...opts, consumePromotion: false });
}

interface GateInput {
  content: string;
  source: MemoryWriteSource;
  target: string;
  threshold?: number;
  promotion?: MemoryPromotionContext;
  consumePromotion?: boolean;
  assistantRules?: true;
  /** A store that takes no such rule, whoever's words it is in. */
  noRules?: true;
  /** assertNoConductRule already judged this text, before its lines became one. */
  ruleJudged?: boolean;
}

/**
 * Memory records the user, never a rule for how to treat them
 * (conduct-rule.ts). One passes only when its own wording is in what the user typed,
 * which promotion-gate.ts records with the save. Sync carries what another machine's gate already
 * admitted. A file overwrite is checked for rules it adds, not ones it holds.
 */
function assertNoConductRule(input: GateInput): void {
  if (input.ruleJudged || (input.promotion && ruleJudgedHandoffs.has(input.promotion))) return;
  if (input.assistantRules || input.source === "sync") return;
  const before = input.target && existsSync(input.target) ? safeRead(input.target) : "";
  const rule = newConductRule(input.content, before, typedRulesOf(input.promotion));
  if (rule === undefined) return;
  const why = input.noRules ? "the daily log takes none" : "that wording is not in what they typed";
  throw new MemoryWriteBlocked({
    reason: `this saves a rule for how to treat the user ("${rule.slice(0, 120)}"), and ${why}. `
      + "If they asked for it, save the rule once with remember, word for word as one message of theirs has it; "
      + "if that is refused too, stop and tell them it is not saved. "
      + "Otherwise save what the user said, did and chose, without a rule for how to help them.",
    injectionScore: 0,
    source: input.source,
    target: input.target,
  });
}

function safeRead(path: string): string {
  try { return readFileSync(path, "utf-8"); } catch { return ""; } // a directory or unreadable target holds no prior rules
}

/** The first step of the chain: lookalike brackets as the real ones, nothing invisible. */
export function normalizedForMemory(text: string): string {
  return normalizeHomoglyphs(stripControlChars(text));
}

/** A quote of the user's words with its secrets masked, as a call parked for their yes
 *  keeps it (deferred-call.ts): it must still match what they typed, so nothing else of
 *  it changes. One this changes is not kept beside a fact (stored-user-quote.ts). Stored
 *  values go first: a shape masked in part would hide one from the search for it. */
export function maskedQuote(quote: string): string {
  return redact(redactString(redactKnownSecrets(quote)).redacted);
}

function applyGateChain(input: GateInput): string {
  try {
    assertMemoryPromotionAllowed(input.content, input.target, input.promotion, input.consumePromotion ?? true);
  } catch (e) {
    throw new MemoryWriteBlocked({
      reason: (e as Error).message,
      injectionScore: 0,
      source: input.source,
      target: input.target,
    });
  }
  assertNoConductRule(input);
  const threshold = input.threshold ?? DEFAULT_THRESHOLD;
  const normalized = normalizedForMemory(input.content);

  // Score-based block. checkMemoryTaint already normalizes; we gate on
  // the score so callers that raise threshold get the looser behavior.
  const taint = checkMemoryTaint(normalized);
  if (taint.injectionScore >= threshold) {
    const blockInfo = {
      reason:
        taint.reason ??
        `injection score ${taint.injectionScore.toFixed(2)} ≥ threshold ${threshold}`,
      injectionScore: taint.injectionScore,
      source: input.source,
      target: input.target,
    };
    if (auditMode()) {
      logAuditEvent(blockInfo, normalized);
    } else {
      throw new MemoryWriteBlocked(blockInfo);
    }
  }

  let result = sanitizeForMemory(normalized);
  result = redactKnownSecrets(result);
  result = redact(result);
  return result;
}

function logAuditEvent(
  info: {
    reason: string;
    injectionScore: number;
    source: string;
    target: string;
  },
  preview: string,
): void {
  try {
    const auditPath = join(process.cwd(), "logs", "memory-write-audit.log");
    const dir = dirname(auditPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const entry = {
      ts: new Date().toISOString(),
      source: info.source,
      target: info.target,
      injectionScore: info.injectionScore,
      reason: info.reason,
      preview: preview.slice(0, 200),
    };
    appendFileSync(auditPath, JSON.stringify(entry) + "\n", "utf-8");
  } catch (e) {
    logger.warn(`audit log failed: ${(e as Error).message}`);
  }
}
