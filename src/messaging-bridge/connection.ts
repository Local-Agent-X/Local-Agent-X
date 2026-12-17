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
  /** Where the user adds the bot to a place they can message it from
   *  (Discord: a server, which is what lets them DM it). */
  addUrl?: string | null;
  /** Where the user opens a chat with the bot (Telegram's t.me link,
   *  Discord's profile page). */
  chatUrl?: string | null;
  /** Discord: whether the bot is in a server at all, null until known. A
   *  bot in no server cannot be messaged. */
  inServer?: boolean | null;
}

/** What a bridge's connect reports. `retryable` marks a failure of the
 *  network or a timeout, not a credential the service refused: one worth
 *  trying again on its own (messaging-bridge/boot-connect.ts). */
export interface BotConnectResult {
  state: ConnectionState;
  botName?: string;
  botUsername?: string;
  error?: string;
  retryable?: boolean;
}

/** Whether a thrown error means the request never got an answer: fetch's
 *  TypeError, an abort or timeout, or a body that was not the API's JSON (a
 *  proxy's or a 5xx error page). A service that answered and refused throws
 *  an Error of its own. */
export function isNetworkFailure(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return error instanceof TypeError || error instanceof SyntaxError || name === "AbortError" || name === "TimeoutError";
}

/** Exponential backoff capped at 60s. Never gives up: only a credential the
 *  service refuses is terminal, and the exponent is clamped so the delay stays
 *  a finite number however long an outage lasts. */
export function backoffDelay(consecutiveErrors: number): number {
  return Math.min(5000 * 2 ** Math.min(consecutiveErrors - 1, 10), 60000);
}

/** The cap on a message from a bot channel's owner. */
export const MAX_INBOUND_CHARS = 10_000;
