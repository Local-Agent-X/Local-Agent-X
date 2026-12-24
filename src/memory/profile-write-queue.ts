/**
 * One write at a time per path. Every profile writer
 * (memory_set_user_field, memory_update_profile, the end-of-turn pass,
 * auto-extract) reads a profile file, awaits an LLM-backed dedupe or
 * compaction, then overwrites the file with what it read plus its change. Two
 * of them in flight at once (the end-of-turn pass and auto-extract both run
 * after a turn) let the later overwrite erase the earlier one's change. Each
 * read-modify-write runs inside withProfileWrite, so the next one reads what
 * the previous one wrote.
 *
 * The key is the path being written. The profile files share one queue, their
 * memory directory; an agent's notes and a project's brief each queue on their
 * own file, so none of the three waits on another.
 */
const tails = new Map<string, Promise<unknown>>();

export function withProfileWrite<T>(path: string, write: () => Promise<T>): Promise<T> {
  const previous = tails.get(path) ?? Promise.resolve();
  const run = previous.then(write, write);
  const tail = run.then(() => undefined, () => undefined);
  tails.set(path, tail);
  void tail.then(() => { if (tails.get(path) === tail) tails.delete(path); });
  return run;
}
