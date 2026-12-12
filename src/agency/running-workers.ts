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
