/**
 * Why a chat can't be compacted by hand right now. The compact route
 * (routes/chat/compact-route.ts) refuses with these words, and a client that
 * offers the button asks first (GET /api/sessions/<id>/context).
 */
import { hasActiveTurn } from "./turn-lock.js";
import { isCompactionHeld } from "./compaction-hold.js";

export const COMPACT_TURN_RUNNING = "A turn is running. Compact when it finishes.";
const MIN_MESSAGES = 10;

/** The reason, or null when it can be compacted. `messageCount` is the saved transcript's. */
export function compactRefusal(sessionId: string, messageCount: number): string | null {
  // Compacting rewrites the transcript; a running turn writes it too, and
  // whichever saved last would drop the other's messages.
  if (hasActiveTurn(sessionId)) return COMPACT_TURN_RUNNING;
  if (isCompactionHeld(sessionId)) return "Already compacting this chat.";
  if (messageCount < MIN_MESSAGES) return `Only ${messageCount} messages (need ${MIN_MESSAGES}+)`;
  return null;
}
