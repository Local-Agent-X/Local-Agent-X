/**
 * Who sent the message a chat's running turn is answering.
 *
 * A turn answers the owner (the desktop app, the paired phone, a voice call,
 * the owner's own account on a messaging bridge, or the app posting into a
 * chat the owner drives), or it answers someone else: another person a bridge
 * lets through, or the agent calling its own chat route. The gates that decide
 * by who asked (tool-execution/who-asked.ts) read it here.
 *
 * Kept per session for exactly as long as the turn holds the session's slot
 * (turn-lock.ts): recorded with the slot held, forgotten when it is released.
 * A dispatch outside any recorded turn reads as null, and the gates treat
 * "nobody on record" as a reason to ask, never as the owner.
 */
import { hasActiveTurn, onTurnRelease } from "./turn-lock.js";

export type TurnStarter =
  | { who: "owner" }
  /** `by` names the sender for a refusal: "a WhatsApp message from Sam (15555550123)". */
  | { who: "other"; by: string };

export const OWNER_TURN: TurnStarter = Object.freeze({ who: "owner" });

const live = new Map<string, TurnStarter>();

/** Record who started the turn holding `sessionId`'s slot. Without a held
 *  slot nothing would ever forget the record, so nothing is recorded. */
export function recordTurnStarter(sessionId: string, starter: TurnStarter): void {
  if (!hasActiveTurn(sessionId)) return;
  live.set(sessionId, starter);
  onTurnRelease(sessionId, () => { if (live.get(sessionId) === starter) live.delete(sessionId); });
}

/** Who started the session's running turn, or null when none is on record. */
export function turnStarterOf(sessionId: string | undefined): TurnStarter | null {
  return (sessionId && live.get(sessionId)) || null;
}

/** Who started a turn that arrived on the chat route, by the credential the
 *  caller held: the agent calling the route itself is not the owner asking;
 *  any other caller holds the owner's credential (undefined: the owner). */
export function chatRouteStarter(role: string): TurnStarter | undefined {
  return role === "agent" ? { who: "other", by: "the agent's own request to the chat route" } : undefined;
}

/** A sender's display name as a refusal may quote it: one line, bounded. A
 *  bridge contact chooses their own name. */
export function senderLabel(name: string): string {
  return name.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 60) || "an unnamed sender";
}
