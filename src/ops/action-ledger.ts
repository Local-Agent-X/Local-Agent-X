/**
 * Operational action ledger — the agent's persistent record of what it DID.
 *
 * op_turns already records each turn's tool calls + outcomes, but it's per-op
 * and the in-memory session→op map (session-bridge) drops ops on completion,
 * so there is no way to ask "what have I done across the last few messages of
 * this conversation?" once an op finishes. This ledger closes that gap: a
 * session-keyed, append-only log written once per committed turn (the single
 * write site is commitTurn). It is a denormalized read-index over op_turns'
 * {tool, status} summary — NOT a second source of truth.
 *
 * Readers (the situational-awareness digest, the read_my_logs tool, and the
 * fast-follow memory consolidation) consume this file; they never re-walk op
 * directories to reconstruct action history.
 *
 * Stored at ~/.lax/action-log/<session-slug>.jsonl. One file per session keeps
 * reads cheap (no global scan) and lets a session's history be dropped wholesale
 * if needed.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { createLogger } from "../logger.js";
import type { ToolDispatchStatus } from "../canonical-loop/public/op-facts.js";
import { readDurableJsonl, updateDurableJsonl } from "../persistence/durable-jsonl.js";
import { yieldEventLoop } from "../util/time.js";

const logger = createLogger("ops.action-ledger");

/** Mirrors the dispatch boundary's status union — the ledger is a denormalized
 *  read-index over op_turns' {tool, resultStatus}, so it carries the same
 *  flavors (blocked/declined/timeout are distinct from error). Old JSONL rows
 *  with only ok/error/cancelled remain valid — the union only widened. */
export type ActionStatus = ToolDispatchStatus;

export interface LedgerAction {
  tool: string;
  status: ActionStatus;
}

export interface ActionLedgerEntry {
  /** ISO timestamp of the committed turn. */
  ts: string;
  sessionId: string;
  opId: string;
  /** chat_turn | voice_turn | agent_turn | … — lets readers distinguish surfaces. */
  opType: string;
  turnIdx: number;
  /** The op's task / originating user message, clipped. Context for read_my_logs. */
  task?: string;
  actions: LedgerAction[];
  terminalReason: "done" | "error" | null;
}

const TASK_MAX_CHARS = 200;
const ACTION_STATUSES = new Set([
  "ok", "error", "blocked", "declined", "timeout", "cancelled",
]);

function ledgerDir(): string {
  return join(getLaxDir(), "action-log");
}

/** The directory holding per-session ledger files. Exposed so memory-side
 *  consumers (operational-ingest) can place their own watermark state beside
 *  the ledgers without duplicating the path. */
export function actionLogDir(): string {
  return ledgerDir();
}

// Session ids can contain path-hostile characters (uuids are fine, but voice
// uses "voice-<uuid>" and callers may pass arbitrary ids). Slug to a safe
// filename; collisions across distinct sessions are not a concern at this scope.
function ledgerPath(sessionId: string): string {
  const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 120) || "default";
  return join(ledgerDir(), `${safe}.jsonl`);
}

/**
 * Append one turn's action summary. No-op for turns with no tool calls (pure
 * conversational turns are noise here) or no session to scope to. Best-effort:
 * a write failure is logged, never thrown — the commit must not fail because
 * the ledger is unwritable.
 */
export function appendActionLedger(entry: ActionLedgerEntry): void {
  appendActionLedgerWithMode(entry, false, false);
}

function isActionLedgerEntry(value: unknown): value is ActionLedgerEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Partial<ActionLedgerEntry>;
  return typeof row.ts === "string" && typeof row.sessionId === "string"
    && typeof row.opId === "string" && typeof row.opType === "string"
    && Number.isSafeInteger(row.turnIdx) && row.turnIdx! >= 0
    && (row.task === undefined || typeof row.task === "string")
    && Array.isArray(row.actions) && row.actions.every((action) =>
      !!action && typeof action.tool === "string" && ACTION_STATUSES.has(action.status))
    && (row.terminalReason === null || row.terminalReason === "done" || row.terminalReason === "error");
}

function appendActionLedgerWithMode(entry: ActionLedgerEntry, strict: boolean, once: boolean): void {
  if (!entry.sessionId) return;
  if (entry.actions.length === 0) return;
  const clipped: ActionLedgerEntry = {
    ...entry,
    task: entry.task ? entry.task.replace(/\s+/g, " ").slice(0, TASK_MAX_CHARS) : undefined,
  };
  try {
    const path = ledgerPath(entry.sessionId);
    updateDurableJsonl(path, isActionLedgerEntry, (rows) =>
      once && rows.some((row) => row.opId === entry.opId && row.turnIdx === entry.turnIdx)
        ? null : clipped);
  } catch (e) {
    logger.warn(`append failed sess=${entry.sessionId}: ${(e as Error).message}`);
    if (strict) throw e;
  }
}

/** Idempotent projection of a committed canonical turn. Same-op writers are
 * serialized by the operation lease lock; the key prevents crash replay from
 * incrementing this denormalized index twice. */
export function appendActionLedgerOnce(entry: ActionLedgerEntry): void {
  appendActionLedgerWithMode(entry, true, true);
}

/**
 * Read a session's ledger, oldest→newest. `limit` keeps the most RECENT N
 * entries; `sinceTs` filters to entries at/after an ISO timestamp.
 */
export function readSessionActions(
  sessionId: string,
  opts: { limit?: number; sinceTs?: string } = {},
): ActionLedgerEntry[] {
  if (!sessionId) return [];
  const path = ledgerPath(sessionId);
  if (!existsSync(path)) return [];
  try {
    const out = readDurableJsonl(path, isActionLedgerEntry)
      .filter((entry) => !opts.sinceTs || entry.ts >= opts.sinceTs);
    return opts.limit && opts.limit > 0 ? out.slice(-opts.limit) : out;
  } catch (e) {
    logger.warn(`read failed sess=${sessionId}: ${(e as Error).message}`);
    return [];
  }
}

// Slack for filesystems that keep a file's modification time to two seconds.
const MTIME_SLACK_MS = 2_000;
const LEDGERS_OPENED_PER_STEP = 8;
const LEDGERS_LOOKED_AT_PER_STEP = 200;

/**
 * Read entries from EVERY session's ledger with ts strictly after `sinceTs`
 * (pass "" for all), sorted oldest→newest across sessions. For cross-session
 * consumers like operational memory consolidation. Dotfiles (e.g. a consumer's
 * watermark state) are skipped.
 *
 * A ledger last written before `sinceTs` holds nothing after it (an entry's
 * timestamp is taken before it is appended), so it is not opened. There is one
 * ledger per session and each read takes that file's lock: with 2,737 of them,
 * opening every one to find the 70 entries a run was after held the event loop
 * for four seconds at each consolidation (2026-12-25). The ones that are
 * opened are read a few at a time, with the loop turning in between.
 */
export async function readAllEntriesSince(sinceTs: string): Promise<ActionLedgerEntry[]> {
  const dir = ledgerDir();
  if (!existsSync(dir)) return [];
  let files: string[];
  try {
    files = readdirSync(dir).filter(f => f.endsWith(".jsonl") && !f.startsWith("."));
  } catch {
    return [];
  }
  const since = sinceTs ? Date.parse(sinceTs) : NaN;
  const unchangedBefore = Number.isFinite(since) ? since - MTIME_SLACK_MS : -Infinity;
  const out: ActionLedgerEntry[] = [];
  let lookedAt = 0;
  let opened = 0;
  for (const f of files) {
    if (++lookedAt % LEDGERS_LOOKED_AT_PER_STEP === 0) await yieldEventLoop();
    const path = join(dir, f);
    try {
      if (statSync(path).mtimeMs < unchangedBefore) continue;
      for (const entry of readDurableJsonl(path, isActionLedgerEntry)) {
        if (!sinceTs || entry.ts > sinceTs) out.push(entry);
      }
    } catch { /* skip unreadable file */ }
    if (++opened % LEDGERS_OPENED_PER_STEP === 0) await yieldEventLoop();
  }
  out.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  return out;
}

/**
 * Flatten the most recent ledger entries into a single newest-last action list,
 * capped at `maxActions`. Convenience for the digest's one-line recent-actions
 * summary.
 */
export function recentActions(sessionId: string, maxActions: number): LedgerAction[] {
  const entries = readSessionActions(sessionId, { limit: maxActions });
  const flat: LedgerAction[] = [];
  for (const e of entries) {
    for (const a of e.actions) flat.push(a);
  }
  return flat.slice(-maxActions);
}
