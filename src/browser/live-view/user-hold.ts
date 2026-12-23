/**
 * Who has the browser: the agent, or its owner by hand (the live view in the
 * Browser panel). While the owner holds a chat's browser the agent's browser
 * calls wait, then are refused (tools/browser-tools/user-hold-gate.ts), so
 * nothing moves under the owner's fingers and the agent never acts on a
 * half-typed form.
 *
 * It ends when the owner hands it back, sends the chat a message
 * (agent-request/prepare-request.ts), leaves the panel, or touches nothing for
 * OWNER_IDLE_MS: long enough to fetch a code from another device.
 */
import { resolveBrowserSessionId } from "../session-owner-registry.js";

export const OWNER_IDLE_MS = 3 * 60_000;

interface Hold {
  timer: ReturnType<typeof setTimeout>;
  /** Runs before the agent gets the browser back. */
  onRelease: () => Promise<void>;
  releasing: Promise<void> | null;
}

const holds = new Map<string, Hold>();
const waiters = new Map<string, Map<string, () => void>>();

function idleTimer(key: string): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => { void handBackBrowser(key); }, OWNER_IDLE_MS);
  timer.unref?.();
  return timer;
}

/** The owner acted on the browser: take it, or keep it. */
export function holdBrowser(sessionId: string, onRelease: () => Promise<void>): void {
  const key = resolveBrowserSessionId(sessionId);
  const held = holds.get(key);
  if (held && !held.releasing) {
    clearTimeout(held.timer);
    held.timer = idleTimer(key);
    return;
  }
  holds.set(key, { timer: idleTimer(key), onRelease, releasing: null });
}

export function browserHeldByUser(sessionId: string): boolean {
  return holds.has(resolveBrowserSessionId(sessionId));
}

/** Give the browser back to the agent. `quiet` drops whoever asked to be told
 *  (onHandedBack): the owner's own message is already starting a turn. */
export async function handBackBrowser(sessionId: string, opts: { quiet?: boolean } = {}): Promise<void> {
  const key = resolveBrowserSessionId(sessionId);
  if (opts.quiet) waiters.delete(key);
  const hold = holds.get(key);
  if (!hold) return;
  clearTimeout(hold.timer);
  hold.releasing ??= hold.onRelease().catch(() => { /* the owner's turn ends whatever it could save */ });
  await hold.releasing;
  if (holds.get(key) !== hold) return;
  holds.delete(key);
  const told = waiters.get(key);
  waiters.delete(key);
  for (const tell of told?.values() ?? []) tell();
}

/** Tell `who` once the owner hands the browser back. */
export function onHandedBack(sessionId: string, who: string, tell: () => void): void {
  const key = resolveBrowserSessionId(sessionId);
  if (!waiters.has(key)) waiters.set(key, new Map());
  waiters.get(key)!.set(who, tell);
}

/** Wait up to `ms` for the agent's turn. False when the owner still has it. */
export async function waitForAgentTurn(sessionId: string, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (browserHeldByUser(sessionId)) {
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
  return true;
}
