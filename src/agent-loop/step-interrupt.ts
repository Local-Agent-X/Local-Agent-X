/**
 * What a chat's agent is in the middle of, so that Send now can end it.
 *
 * A message sent mid-turn is read at the agent's next step. Send now ends the
 * step it is on: whatever runs for the chat says here how it ends at once, or
 * that it must finish (a file being written, a mail going out). It is no Stop:
 * the turn goes on, and its next step reads the message.
 */

/** Ends it now and answers null, or says what must finish first, in words for a
 *  person: "" when there are none. */
export type EndNow = () => string | null;
interface Running { end: EndNow; isReply: boolean }

const running = new Map<string, Set<Running>>();

/** `end` is asked while this runs. `isReply`: a reply being written, which
 *  goes on while a call must finish: a provider that runs the tools itself
 *  would lose the call with the reply. Call the result once it is over. */
export function whileRunning(sessionId: string, end: EndNow, isReply = false): () => void {
  const entry: Running = { end, isReply };
  const all = running.get(sessionId) ?? new Set<Running>();
  running.set(sessionId, all.add(entry));
  return () => {
    all.delete(entry);
    if (all.size === 0 && running.get(sessionId) === all) running.delete(sessionId);
  };
}

/** End what runs for the chat. Answers what must finish, each as {@link EndNow} says it. */
export function interruptStep(sessionId: string): string[] {
  const all = [...running.get(sessionId) ?? []];
  const mustFinish = all.filter((r) => !r.isReply).map((r) => r.end()).filter((what): what is string => what !== null);
  if (mustFinish.length === 0) for (const reply of all.filter((r) => r.isReply)) reply.end();
  return mustFinish;
}
