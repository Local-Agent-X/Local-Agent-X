/**
 * Send now, for a reply being written: every adapter stops its stream at the
 * next event once a message waits (hasInjects). A model that reasons in silence,
 * or has not begun, sends no event for minutes, so Send now gives it one.
 */
import { whileRunning } from "../../agent-loop/step-interrupt.js";

/** Nothing the provider sent: the adapter looks at its queue again. */
export interface SendNowWake { type: "send_now" }

export async function* wakeOnSendNow<T>(stream: AsyncIterable<T>, sessionId: string | undefined): AsyncGenerator<T | SendNowWake> {
  if (!sessionId) { yield* stream; return; }
  const events = stream[Symbol.asyncIterator]();
  let wake = (): void => {};
  let asked = false;
  let next: Promise<IteratorResult<T>> | undefined;
  let ended = false;
  const over = whileRunning(sessionId, () => { asked = true; wake(); return null; }, true);
  try {
    for (;;) {
      const event = next ??= events.next();
      const first = asked ? null : await new Promise<IteratorResult<T> | null>((resolve, reject) => {
        wake = () => resolve(null);
        event.then(resolve, reject);
      });
      if (first === null) { asked = false; yield { type: "send_now" }; continue; }
      next = undefined;
      if (first.done) { ended = true; return; }
      yield first.value;
    }
  } finally {
    over();
    if (!ended) {
      const closed = events.return?.();
      // An event still on its way holds the close back until it comes; the
      // adapter has aborted the request, and nobody waits for either.
      if (next) { next.catch(() => {}); closed?.catch(() => {}); } else await closed;
    }
  }
}
