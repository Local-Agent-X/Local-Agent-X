/**
 * Webhooks that reach this desktop through the broker (vendor/hooks.ts): a third
 * party POSTs to the broker's public /hooks/<hook id>, the broker hands the call
 * to the desktop's main broker connection, and it is answered here, in-process.
 * Nothing about the call becomes an HTTP request on this machine: no route, no
 * operator token, no path from the wire. A call can only start the job whose
 * webhook trigger has that id (agents/job-triggers.ts webhookCalled).
 *
 * A leaf module: the agents side registers what the hooks are and how a call is
 * answered (setHookHandler), and each live main connection registers how it
 * sends the list (addHookSender), so neither side imports the other.
 */
import { HOOK_MAX_PER_PAIRING } from "./vendor/hooks.js";

export interface HookCall { hookId: string; body: string; contentType: string }

/** Where the public address of a hook starts: the broker this desktop dials
 *  (LAX_BROKER_URL, else production), as https. */
export function publicHookBase(env: NodeJS.ProcessEnv = process.env): string {
  const broker = env.LAX_BROKER_URL?.trim() || "wss://broker.agentxos.ai";
  return `${broker.replace(/^ws(s?):\/\//, "http$1://").replace(/\/+$/, "")}/hooks/`;
}

export interface HookHandler {
  /** The webhook ids this desktop answers right now. */
  ids(): string[];
  /** Start what waits on the hook; the status the caller gets (202, or 404 for no such hook). */
  answer(call: HookCall): number;
}

let handler: HookHandler | null = null;
const senders = new Set<(ids: string[]) => void>();

export function setHookHandler(next: HookHandler | null): void {
  handler = next;
}

export function currentHookIds(): string[] {
  return (handler?.ids() ?? []).slice(0, HOOK_MAX_PER_PAIRING);
}

/** The status for one call. With nothing registered yet (the server still
 *  starting), 503: the caller may retry. */
export function answerHookCall(call: HookCall): number {
  return handler ? handler.answer(call) : 503;
}

/** A main broker connection that the broker said takes hooks: it gets the list
 *  now and whenever it changes. Returns how to stop. */
export function addHookSender(send: (ids: string[]) => void): () => void {
  senders.add(send);
  send(currentHookIds());
  return () => { senders.delete(send); };
}

/** The hooks changed (an agent's job was saved): every live connection re-sends them. */
export function announceHooks(): void {
  const ids = currentHookIds();
  for (const send of senders) send(ids);
}
