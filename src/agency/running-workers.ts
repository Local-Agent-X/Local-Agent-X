/**
 * "Does this chat have workers it spawned still running?" — answerable from
 * the canonical loop's middlewares without importing the Handler.
 *
 * A static import of agency/handler.ts from a middleware closes a module
 * cycle (handler -> canonical-loop/index -> chat-runner -> middlewares/host
 * -> middlewares/registry -> the middleware), and the server crashed at boot
 * with "Cannot access 'openStepsMiddleware' before initialization"
 * (2026-12-11). This module imports nothing; the Handler registers itself
 * when it is created, so with no Handler there are no workers and the answer
 * is false, which is exact.
 */
type RunningWorkersProbe = (parentSessionId: string) => boolean;

let probe: RunningWorkersProbe | null = null;

/** Called once by the Handler singleton. */
export function registerRunningWorkersProbe(fn: RunningWorkersProbe): void {
  probe = fn;
}

export function chatHasRunningWorkers(parentSessionId: string): boolean {
  return probe?.(parentSessionId) ?? false;
}

type SpawnerProbe = (runSessionId: string) => string | undefined;

let spawnerProbe: SpawnerProbe | null = null;

/** Called once by the Handler singleton. */
export function registerSpawnerProbe(fn: SpawnerProbe): void {
  spawnerProbe = fn;
}

/** The chat a session's work belongs to, for what is shown on the chat's row: the
 *  chat that spawned the run, through however many runs in between. A session
 *  that is no run's own (a chat, one a run borrowed) is itself. */
export function chatOfSession(sessionId: string): string {
  const passed = new Set<string>();
  let at = sessionId;
  for (let by = spawnerProbe?.(at); by && !passed.has(by); by = spawnerProbe?.(at)) {
    passed.add(at);
    at = by;
  }
  return at;
}

type RunNameProbe = (runSessionId: string) => string | undefined;

let nameProbe: RunNameProbe | null = null;

/** Called once by the Handler singleton. */
export function registerRunNameProbe(fn: RunNameProbe): void {
  nameProbe = fn;
}

/** The name a spawned run goes by (the one on its card, which its spawner
 *  gave it or the Handler made from its role), by the session it runs in.
 *  Undefined for a session that is no run of this process's Handler: a chat,
 *  or a run from before a restart. Asked through the same door as above, for
 *  the same reason: what names a run for the user must not import the Handler. */
export function runNameOfSession(runSessionId: string): string | undefined {
  return nameProbe?.(runSessionId);
}
