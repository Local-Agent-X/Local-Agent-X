/**
 * Why a chat can't be compacted by hand right now. The compact route
 * (routes/chat/compact-route.ts) refuses with these words, and a client that
 * offers the button asks first (GET /api/sessions/<id>/context).
 */
import { manualCut } from "../context-manager/checkpoint-history.js";
import { sanitizeHistory } from "../providers/sanitize.js";
import type { Session } from "../types.js";
import { hasActiveTurn } from "./turn-lock.js";
import { isCompacting } from "./compaction-hold.js";

export const COMPACT_TURN_RUNNING = "A turn is running. Compact when it finishes.";
/** Why there is nothing older to compact: of a chat compacted before, or never. */
export const nothingOlder = (checkpoint: Session["compactionCheckpoint"]): string => checkpoint
  ? "Already compacted: every message since then is recent enough to send in full."
  : "Nothing to compact yet: every message is recent enough to send in full.";
const MIN_MESSAGES = 10;

/** The reason, or null when it can be compacted. `session` is the saved chat. */
export function compactRefusal(sessionId: string, session: Pick<Session, "messages" | "compactionCheckpoint"> | null): string | null {
  // A running turn saves the chat too, and has already read it uncompacted.
  if (hasActiveTurn(sessionId)) return COMPACT_TURN_RUNNING;
  if (isCompacting(sessionId)) return "Already compacting this chat.";
  const messages = session?.messages ?? [];
  if (messages.length < MIN_MESSAGES) return `Only ${messages.length} messages (need ${MIN_MESSAGES}+)`;
  if (manualCut(sanitizeHistory(messages), session?.compactionCheckpoint) === null) return nothingOlder(session?.compactionCheckpoint);
  return null;
}
