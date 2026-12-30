/**
 * The last context measurement of each chat: the prompt the provider counted
 * for the chat's latest round, which is what the desktop's gauge shows
 * (chat-runner/event-pump.ts). The gauge is told as the round commits; a client
 * that asks later (GET /api/sessions/<id>/context, the phone) reads it here.
 *
 * The latest is in memory. The one a turn ended with is also kept in
 * context-readings.json, for after a restart: one write a turn, in a file of
 * its own, so that nothing of the chat itself changes with it. A private chat's
 * is not written.
 *
 * It measured a conversation, and says which ({@link ReadTo}): one that was cut,
 * rewritten or compacted since is another. What does that forgets it too, so
 * that nothing stays on disk. It names the provider and model it was measured
 * on, so a chat moved to another model is never shown it; it holds no
 * percentage, which is worked out for the model's window when it is asked for.
 *
 * With it goes what that round's request was made of, estimated
 * (context-manager/context-breakdown.ts): counts by kind. The names of the
 * tools whose results they are stay in memory; they are the chat's to tell.
 */
import { join } from "node:path";
import type { ContextSpend } from "../context-manager/context-breakdown.js";
import type { AnthropicBillingLane } from "../context-manager/effective-window.js";
import { OP_TYPE } from "../ops/op-types.js";
import type { Op } from "../ops/types.js";
import { getLaxDir } from "../lax-data-dir.js";
import { createLogger } from "../logger.js";
import { messageProvenance, provenanceForWrite } from "../memory/session-message-provenance.js";
import { privateSessionIds } from "../session/private-session.js";
import type { Session } from "../types.js";
import { createJsonStore } from "../util/json-store.js";

const logger = createLogger("canonical-loop.context-reading");

/** One round's prompt, as `turn_committed` carries it. */
export interface MeasuredRound {
  promptTokens: number;
  /** The model the provider answered as: what the window is sized for. */
  model: string;
  transport: AnthropicBillingLane;
}

export interface SessionContextReading extends MeasuredRound {
  /** The provider and model the chat was set to when its turn began. */
  askedProvider: string | undefined;
  askedModel: string | undefined;
  measuredAt: number;
  /** What the round's request was made of; absent when that was not worked out. */
  spend?: ContextSpend;
  /** Set once its turn is in the chat. */
  readTo?: ReadTo;
}

/** The conversation a reading is of: its rows, the last one's id, and how many
 *  of them a summary stood for. */
interface ReadTo { rows: number; lastId: string; covered: number }

const MAX_SESSIONS = 500;
const readings = new Map<string, SessionContextReading>();
const saved = createJsonStore<{ readings: Record<string, SessionContextReading> }>(
  () => join(getLaxDir(), "context-readings.json"),
  { defaults: () => ({ readings: {} }) },
);

/** Keep a committed round's measurement for its chat. Only a chat's own turns:
 *  a worker carries the chat's id and measures a conversation of its own. */
export function recordSessionContextReading(op: Op, round: MeasuredRound, spend?: () => ContextSpend | null): void {
  const sessionId = op.canonical?.sessionId ?? op.sessionId;
  if (!sessionId || op.type !== OP_TYPE.chatTurn) return;
  readings.delete(sessionId); // re-inserted last: the oldest is dropped first
  readings.set(sessionId, {
    promptTokens: round.promptTokens,
    model: round.model,
    transport: round.transport,
    askedProvider: op.contextPack?.routing?.preferredProvider,
    askedModel: op.model,
    measuredAt: Date.now(),
    ...spentIn(op, spend),
  });
  if (readings.size > MAX_SESSIONS) readings.delete(readings.keys().next().value!);
}

/** Beside the measurement, never in its way: this runs inside the turn's commit. */
function spentIn(op: Op, spend: (() => ContextSpend | null) | undefined): Pick<SessionContextReading, "spend"> {
  try {
    const parts = spend?.();
    return parts ? { spend: parts } : {};
  } catch (e) {
    logger.warn(`what ${op.id}'s round was spent on is not known: ${(e as Error).message}`);
    return {};
  }
}

/** The turn's rows are in the chat, which is about to be saved: what it measured is of that conversation, and is kept. */
export function keepSessionContextReading(session: Session): void {
  const reading = readings.get(session.id);
  const last = session.messages.at(-1);
  if (!reading || reading.readTo || !last) return;
  // The id the save gives the row, if nothing gave it one before.
  const { id: lastId } = provenanceForWrite(last, new Date().toISOString());
  reading.readTo = { rows: session.messages.length, lastId, covered: session.compactionCheckpoint?.coversThrough ?? 0 };
  try {
    const isPrivate = new Set(privateSessionIds());
    if (isPrivate.has(session.id)) return dropSaved(session.id);
    saved.mutate((draft) => {
      const others = Object.entries(draft.readings).filter(([id]) => id !== session.id && !isPrivate.has(id));
      draft.readings = Object.fromEntries([...others, [session.id, countsOnly(reading)]].slice(-MAX_SESSIONS));
    });
  } catch (e) {
    logger.warn(`not kept for after a restart: ${(e as Error).message}`);
  }
}

/** The chat's last measurement. `session`: the chat as it is now, and then only
 *  one of that conversation. */
export function sessionContextReading(sessionId: string, session?: Session | null): SessionContextReading | null {
  const reading = readings.get(sessionId) ?? savedReading(sessionId);
  return reading && (!session || !reading.readTo || isStillThere(reading.readTo, session)) ? reading : null;
}

function isStillThere({ rows, lastId, covered }: ReadTo, { messages, compactionCheckpoint }: Session): boolean {
  const last = messages[rows - 1];
  return last !== undefined && messageProvenance(last)?.id === lastId && (compactionCheckpoint?.coversThrough ?? 0) === covered;
}

function savedReading(sessionId: string): SessionContextReading | null {
  const entries = saved.load().readings;
  const reading: unknown = Object.hasOwn(entries, sessionId) ? entries[sessionId] : null;
  if (!isSavedReading(reading)) return null;
  const { spend, ...measured } = reading;
  return isSpend(spend) ? { ...measured, spend } : measured;
}

function countsOnly({ spend, ...reading }: SessionContextReading): SessionContextReading {
  return spend ? { ...reading, spend: { parts: spend.parts, messages: spend.messages } } : reading;
}

function isSpend(value: unknown): value is ContextSpend {
  const { parts, messages } = (value ?? {}) as { parts?: unknown; messages?: unknown };
  const counts = (o: unknown): boolean => typeof o === "object" && o !== null && Object.values(o).every((n) => Number.isFinite(n) && (n as number) >= 0);
  return counts(parts) && typeof messages === "object" && messages !== null && Object.values(messages).every(counts);
}

function isSavedReading(value: unknown): value is SessionContextReading {
  const r = value as SessionContextReading | null;
  return typeof r === "object" && r !== null && Number.isFinite(r.promptTokens) && typeof r.model === "string" && (r.transport === "cli" || r.transport === "api")
    && Number.isFinite(r.measuredAt) && Number.isInteger(r.readTo?.rows) && typeof r.readTo?.lastId === "string" && Number.isInteger(r.readTo.covered);
}

/** The conversation it measured is gone: compacted, cut or erased. */
export function forgetSessionContextReading(sessionId: string): void {
  readings.delete(sessionId);
  try { dropSaved(sessionId); } catch (e) { logger.warn(`a reading that no longer holds stays on disk: ${(e as Error).message}`); }
}

/** Test seam: the app ends, and what is in memory with it. */
export function resetSessionContextReadings(): void {
  readings.clear();
}

function dropSaved(sessionId: string): void {
  if (Object.hasOwn(saved.load().readings, sessionId)) saved.mutate((draft) => { delete draft.readings[sessionId]; });
}
