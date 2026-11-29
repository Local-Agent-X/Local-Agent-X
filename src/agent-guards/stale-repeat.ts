/**
 * Which committing calls are stale repeats: the exact call (same tool, same
 * arguments) succeeded, and no other change has landed since. Running it
 * again changes nothing, and for a call that is not idempotent (create an
 * event, send a message) it does the thing twice. The worker lane withholds
 * such a call before it runs (canonical-loop/middlewares/loop-detection.ts).
 *
 * "Since" is the point. The rule used to be "this call ever succeeded", which
 * also caught correct work: a worker settling its tool versions wrote
 * firebase.json, changed it, then put the first version back. That was an
 * exact repeat of a call that had succeeded, it was needed, and the guard
 * dropped the whole fourteen-call batch it came in, four times over (Shop
 * Helper, 2026-11-28). A call made again after something else changed is not a
 * repeat of the state it now runs against.
 *
 * Kept as epochs: every turn that lands a change not already landed in the
 * current epoch opens a new one, and each successful call is stamped with the
 * epoch it last landed in. A call is stale while its stamp is the current
 * epoch. A batch re-sent whole is stale whole; one call of it re-sent after
 * any other change is not.
 */

/** How many call keys are remembered; the oldest is forgotten first. */
const KEY_MEMORY = 256;

export interface RepeatEpochs {
  epoch: number;
  /** Call key (strategy-pivot-pattern.ts successfulCommittingCallKey) to the epoch it last succeeded in. */
  byKey: Map<string, number>;
}

export function createRepeatEpochs(): RepeatEpochs {
  return { epoch: 0, byKey: new Map() };
}

/** The call with this key succeeded and nothing else has changed since. */
export function isStaleRepeat(epochs: RepeatEpochs, key: string): boolean {
  return epochs.byKey.get(key) === epochs.epoch;
}

/** Record the committing calls that succeeded in one turn. */
export function noteLandedCalls(epochs: RepeatEpochs, keys: readonly string[]): void {
  if (keys.length === 0) return;
  if (keys.some((key) => !isStaleRepeat(epochs, key))) epochs.epoch++;
  for (const key of keys) {
    epochs.byKey.delete(key);
    epochs.byKey.set(key, epochs.epoch);
  }
  while (epochs.byKey.size > KEY_MEMORY) epochs.byKey.delete(epochs.byKey.keys().next().value!);
}
