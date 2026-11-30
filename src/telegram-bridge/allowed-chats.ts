// Telegram's owner allowlist. The lock itself (default-deny, the claim
// window, the config file) is shared by every bot-token channel and lives in
// messaging-bridge/owner-lock.ts; what is Telegram's own is the id format.

import { readAllowedIds } from "../messaging-bridge/owner-lock.js";

export { CLAIM_WINDOW_MS, claimWindowRemainingMs } from "../messaging-bridge/owner-lock.js";

/** Sanitize + filter chat IDs. Telegram IDs are signed 64-bit integers —
 *  positive for users, negative for groups and supergroups. Rejects anything
 *  that isn't a plausible integer so a typo can't silently widen the
 *  allowlist to an unusable value. */
export function sanitizeChatIds(ids: string[]): Set<string> {
  return new Set(
    ids
      .map(id => String(id).trim())
      .filter(id => /^-?[1-9]\d{0,18}$/.test(id)),
  );
}

/** The chats the bot is locked to, as ~/.lax/telegram-config.json holds them. */
export function loadAllowedChats(dataDir: string): Set<string> {
  return readAllowedIds(dataDir, "telegram", sanitizeChatIds);
}
