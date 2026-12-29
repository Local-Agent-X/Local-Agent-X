/**
 * The last context measurement of each chat: the prompt the provider counted
 * for the chat's latest round, which is what the desktop's gauge shows
 * (chat-runner/event-pump.ts). The gauge is told as the round commits; a client
 * that asks later (GET /api/sessions/<id>/context, the phone) reads it here.
 *
 * Kept in memory, as the gauge is: after a restart there is no reading until
 * the chat's next round. A compact forgets it (routes/chat/compact-route.ts),
 * since it measured a conversation that is no longer there. It names the
 * provider and model it was measured on, so a chat moved to another model is
 * never shown it.
 */
import type { AnthropicBillingLane } from "../context-manager/effective-window.js";
import { OP_TYPE } from "../ops/op-types.js";
import type { Op } from "../ops/types.js";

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
}

const MAX_SESSIONS = 500;
const readings = new Map<string, SessionContextReading>();

/** Keep a committed round's measurement for its chat. Only a chat's own turns:
 *  a worker carries the chat's id and measures a conversation of its own. */
export function recordSessionContextReading(op: Op, round: MeasuredRound): void {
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
  });
  if (readings.size > MAX_SESSIONS) readings.delete(readings.keys().next().value!);
}

export function sessionContextReading(sessionId: string): SessionContextReading | null {
  return readings.get(sessionId) ?? null;
}

export function forgetSessionContextReading(sessionId: string): void {
  readings.delete(sessionId);
}
