/** Units of time and a timer, so modules stop declaring their own. */

/** One day in milliseconds. */
export const MS_PER_DAY = 86_400_000;

/** Resolve after `ms` milliseconds, or as soon as `signal` stops: at once when
 *  it already has. It never rejects; a caller that must know asks the signal. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Let everything waiting on the event loop run before going on. A long
 *  synchronous job calls this between its steps so the server keeps answering. */
export function yieldEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}
