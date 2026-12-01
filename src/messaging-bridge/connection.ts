// What every bot channel's bridge reports, and how it waits between
// reconnects.

export type ConnectionState = "disconnected" | "connecting" | "connected" | "error";

/** A bot channel's status, as Settings shows it. */
export interface BotStatus {
  state: ConnectionState;
  /** The bot's own name on the channel, once signed in. */
  botName: string | null;
  /** The bot's handle, where the channel has one (Telegram's @username). */
  botUsername?: string | null;
  error: string | null;
  allowedChatIds: string[];
  claimWindowMsRemaining: number;
}

/** Exponential backoff capped at 60s. Never gives up: only a credential the
 *  service refuses is terminal, and the exponent is clamped so the delay stays
 *  a finite number however long an outage lasts. */
export function backoffDelay(consecutiveErrors: number): number {
  return Math.min(5000 * 2 ** Math.min(consecutiveErrors - 1, 10), 60000);
}

/** The cap on a message from a bot channel's owner. */
export const MAX_INBOUND_CHARS = 10_000;
