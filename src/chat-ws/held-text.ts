// The words of a reply on their way to the chat's clients.
//
// A model's words come a token at a time. Sent one by one, each costs a
// JSON.stringify and a send per socket, so they are held for a moment and go out
// joined (2026-07-13 audit I2). Only the sending waits: what a later subscriber
// is replayed (ActiveChat's runs) is written as each word comes.
//
// Holding is what could put words out of order: whatever is sent past them
// arrives first (2026-12-28: a waiting message's `inject_consumed` overtook the
// end of the reply it cut, and the phone drew that end into the next answer).
// So this one queue per chat holds them, whoever wrote them, and every way to
// the chat's clients lets them go first: broadcastToSession, broadcastAll,
// sendFrame, the worker relay, and each step at which a client begins to follow
// the chat. A new way must too (held-text.test.ts).

/** 30 ms is about 33 paints a second, above what the clients draw at. */
const HOLD_MS = 30;

interface Held {
  /** In the order written. Words merge into the last run when both go out by the
   *  same `send`, so one lane of one turn is one frame and lanes never swap. */
  runs: Array<{ send: (text: string) => void; text: string }>;
  timer: NodeJS.Timeout;
}
const heldBySession = new Map<string, Held>();

/** Hold `text` for `sessionId`; `send` sends it, joined to its neighbours. */
export function holdText(sessionId: string, text: string, send: (text: string) => void): void {
  let held = heldBySession.get(sessionId);
  if (!held) {
    const timer = setTimeout(() => releaseHeldText(sessionId), HOLD_MS);
    timer.unref?.(); // never holds the process open
    held = { runs: [], timer };
    heldBySession.set(sessionId, held);
  }
  const last = held.runs.at(-1);
  if (last?.send === send) last.text += text;
  else held.runs.push({ send, text });
}

/** Send what is held for `sessionId` now. Taken out before it is sent: sending
 *  goes through broadcastToSession, which asks for this again. */
export function releaseHeldText(sessionId: string): void {
  const held = heldBySession.get(sessionId);
  if (!held) return;
  heldBySession.delete(sessionId);
  clearTimeout(held.timer);
  for (const run of held.runs) run.send(run.text);
}
