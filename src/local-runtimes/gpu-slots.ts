/**
 * The local GPU's model-call slots, shared by the owner's chat and a build's
 * work (owner, 2026-12-14). A runtime on this machine serves as many model
 * calls at once as it was started with; LAX never sends it more, so it never
 * queues one inside the runtime where LAX cannot order it.
 *
 * - The chat gets a slot of its own when the runtime has two or more: work
 *   uses all but one. With a single slot the chat goes next: a call that is
 *   waiting for the chat is served before any waiting work call, so the build
 *   starts no new call while the chat waits. A call in flight is never cut.
 * - Who is calling is the op's lane (the scheduler opens the scope at launch):
 *   the interactive lane is the chat, every other lane and anything outside an
 *   op is work. A build's own loop opens the work scope, so judgments it makes
 *   from a chat-started kickoff are work, not chat.
 * - Every runtime on loopback shares this machine's one gate (they share its
 *   GPU); another machine's endpoint gets a gate of its own.
 *
 * The slot count each runtime runs with is read from the runtime where it says
 * (local-runtime-slots.ts); one it cannot tell counts as one.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { isLoopbackUrl } from "../local-only-policy.js";

export type ModelCaller = "chat" | "work";

const callerScope = new AsyncLocalStorage<ModelCaller>();

export function runAsModelCaller<T>(caller: ModelCaller, fn: () => T): T {
  return callerScope.run(caller, fn);
}

export function modelCallerInScope(): ModelCaller {
  return callerScope.getStore() ?? "work";
}

interface Waiter { caller: ModelCaller; grant: () => void }

interface Gate { slots: number; chat: number; work: number; waiting: Waiter[] }

const gates = new Map<string, Gate>();

/** This machine for a loopback endpoint, else the endpoint's own origin. */
export function gateKey(baseUrl: string): string {
  if (isLoopbackUrl(baseUrl)) return "this-machine";
  try { return new URL(baseUrl).origin; } catch { return baseUrl; }
}

function gateFor(key: string): Gate {
  let g = gates.get(key);
  if (!g) { g = { slots: 1, chat: 0, work: 0, waiting: [] }; gates.set(key, g); }
  return g;
}

/** Work may use every slot but the one kept for the chat; with one slot, that one. */
export function workSeats(slots: number): number {
  return Math.max(1, slots - 1);
}

function fits(g: Gate, caller: ModelCaller): boolean {
  if (g.chat + g.work >= g.slots) return false;
  return caller === "chat" || g.work < workSeats(g.slots);
}

function serveWaiting(g: Gate): void {
  for (;;) {
    // A waiting chat call goes first; work waits behind it in arrival order.
    const i = g.waiting.findIndex((w) => w.caller === "chat");
    const next = i >= 0 ? i : 0;
    const w = g.waiting[next];
    if (!w || !fits(g, w.caller)) return;
    g.waiting.splice(next, 1);
    w.grant();
  }
}

export interface TakeSlotOptions {
  baseUrl: string;
  /** How many calls the runtime serves at once (local-runtime-slots.ts). */
  slots: number;
  caller?: ModelCaller;
  signal?: AbortSignal;
  /** Called once if the call has to wait, with who holds the slots. */
  onWait?: (holders: { chat: number; work: number }) => void;
}

/**
 * Wait for a slot, then hold it until the returned release is called. Resolves
 * null when the signal aborts while waiting (the call is not made).
 */
export async function takeModelSlot(o: TakeSlotOptions): Promise<(() => void) | null> {
  const caller = o.caller ?? modelCallerInScope();
  const g = gateFor(gateKey(o.baseUrl));
  g.slots = Math.max(1, Math.floor(o.slots));
  const hold = (): (() => void) => {
    g[caller] += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      g[caller] -= 1;
      serveWaiting(g);
    };
  };
  // Work queues behind anything waiting; a chat call only behind another chat.
  const ahead = caller === "chat" ? g.waiting.some((w) => w.caller === "chat") : g.waiting.length > 0;
  if (!ahead && fits(g, caller)) return hold();
  if (o.signal?.aborted) return null;
  o.onWait?.({ chat: g.chat, work: g.work });
  return new Promise((resolve) => {
    const w: Waiter = {
      caller,
      grant: () => { o.signal?.removeEventListener("abort", onAbort); resolve(hold()); },
    };
    const onAbort = (): void => {
      const at = g.waiting.indexOf(w);
      if (at >= 0) g.waiting.splice(at, 1);
      resolve(null);
      serveWaiting(g);
    };
    o.signal?.addEventListener("abort", onAbort, { once: true });
    g.waiting.push(w);
    serveWaiting(g);
  });
}

/** Local build jobs that may run at once on this machine's GPU (the scheduler's
 *  `gpu:0` seats): the work seats of the slot count last seen. */
export function localJobSeats(): number {
  // "One at a time, or two when the card has room for two slots" (owner,
  // 2026-12-14): never more than two, whatever the runtime allows.
  return Math.min(2, workSeats(gates.get("this-machine")?.slots ?? 1));
}

export function _resetModelSlotsForTests(): void {
  gates.clear();
}
