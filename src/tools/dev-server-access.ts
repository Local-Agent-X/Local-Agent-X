/**
 * The connector's way to start a dev server — a dependency-free module so
 * connector-proxy can wake a backend WITHOUT importing dev-server.ts, which
 * imports connector-proxy.ts (that would be a cycle).
 *
 * `wake` is registered by dev-server.ts at load: connector traffic for
 * dev-<appId> starts a backend that is not running (not yet started since boot,
 * or stopped by the user), so the app's next request brings it back.
 */

let wake: ((appId: string) => void) | null = null;

/** dev-server.ts registers its ensureDevServerRunning here at load. */
export function setDevServerWake(fn: (appId: string) => void): void {
  wake = fn;
}

/** Connector traffic for dev-<appId> calls this: starts the backend on demand
 *  when it is not running. */
export function wakeDevServer(appId: string): void {
  try { wake?.(appId); } catch { /* best-effort */ }
}
