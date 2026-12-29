/**
 * What holds for one call of a session and nothing else: a value the call's
 * own async work reads in place of the session's, so two calls of one session
 * at once (two approved from the inbox) never share or clear each other's.
 * It ends with the call: work the call left running reads the session's again.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export interface CallScope<T> {
  /** Run `fn` with `value` standing for `sessionId`'s own. */
  run<R>(sessionId: string, value: T, fn: () => Promise<R>): Promise<R>;
  /** The holder in force for `sessionId` here, or undefined outside a call. */
  of(sessionId: string): { value: T } | undefined;
}

export function createCallScope<T>(): CallScope<T> {
  const store = new AsyncLocalStorage<{ sessionId: string; value: T; over: boolean }>();
  return {
    run: async (sessionId, value, fn) => {
      const held = { sessionId, value, over: false };
      try { return await store.run(held, fn); } finally { held.over = true; }
    },
    of: (sessionId) => {
      const held = store.getStore();
      return held && !held.over && held.sessionId === sessionId ? held : undefined;
    },
  };
}
