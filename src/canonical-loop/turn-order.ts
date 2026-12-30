// What a chat turn does beside its event stream, kept in the stream's order.
//
// The words of a chat turn wait in its event pump (chat-runner/event-pump.ts)
// until the runner takes them out, a few microtasks later. A tool's events and
// the notice that a waiting message was read do not go through the pump, so said
// at once they could pass the words said before them. They are done here
// instead: as soon as everything the op has queued was handed over, which is
// now when nothing is queued. An op with no pump (a spawned agent, a turn taken
// up again after a restart) has nothing to wait behind.

type Act = () => void;

const queueOf = new Map<string, (act: Act) => void>();

/** The op's pump takes what must wait its turn. Returns the end of that. */
export function keepTurnOrder(opId: string, queue: (act: Act) => void): () => void {
  queueOf.set(opId, queue);
  return () => { if (queueOf.get(opId) === queue) queueOf.delete(opId); };
}

/** Do `act` after what the op's turn has said so far, or now if that is out. */
export function inTurnOrder(opId: string, act: Act): void {
  const queue = queueOf.get(opId);
  if (queue) queue(act);
  else act();
}
