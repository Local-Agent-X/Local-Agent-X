/**
 * Per-session state held only in this process's memory.
 *
 * A run placed in the worker process (canonical-loop/process-execution-backend.ts)
 * rebuilds its fences, allowed paths, work root and threat state from its op
 * record, and nothing else: every other per-session setting this server holds
 * in memory is absent there, and each store's lookup reads absence as "the
 * default". So a worker spawned from a tainted chat sent from a session its
 * egress gate thought clean, one spawned by a scheduled job pinned to a
 * profile ran under the global one, and an autopilot round would have run its
 * shell and self_edit outside its worktree (worker parity audit, 2026-12-13).
 *
 * Each such store declares itself here, and a run whose session holds any of
 * it stays in this process, where the store is read. A store that is
 * rebuilt in the worker process from the run's record is not declared; the
 * completeness test (process-local-state.test.ts) lists every per-session
 * store with its reason, so a new one fails until it says which it is.
 */

const holders = new Map<string, (sessionId: string) => boolean>();

/** Declare a store of per-session state that lives only in this process.
 *  `holds` says whether it has anything for the session that differs from
 *  what the worker process would read for it. */
export function declareProcessLocalState(name: string, holds: (sessionId: string) => boolean): void {
  holders.set(name, holds);
}

/** The process-local stores holding state for `sessionId`, by name. */
export function processLocalStateOf(sessionId: string): string[] {
  const held: string[] = [];
  for (const [name, holds] of holders) if (holds(sessionId)) held.push(name);
  return held;
}
