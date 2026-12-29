/**
 * What Send now does to the tool calls of a step (agent-loop/step-interrupt.ts).
 *
 * A call is ended only when its policy row says that does no harm (`cutShort`)
 * and the row's other facts agree for this very call: it only reads, and it
 * commits nothing. Every other call, one nothing is known of included, runs to
 * its end. A tool that waits on work going on elsewhere (a shell command, a
 * worker) can end the wait itself ({@link endWaitWith}). Calls the step had not
 * begun are not begun. Each call keeps its one result, which says so.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { whileRunning } from "../agent-loop/step-interrupt.js";
import { isCommittingCall } from "../committing-tool-check.js";
import { drainsQueue } from "../session/turn-order.js";
import { isReadOnlyCall, policyRowOf } from "../tool-registry.js";
import type { ToolResult } from "../types.js";
import { declined } from "../tools/result-helpers.js";

type CutShort = "read" | "wait";

/** How this call may be ended early, or undefined: it may not. */
export function cutShortOf(name: string, args: Record<string, unknown>): CutShort | undefined {
  const kind = policyRowOf(name)?.cutShort;
  return kind && isReadOnlyCall(name, args) && !isCommittingCall(name, args) ? kind : undefined;
}

const ENDED: Record<CutShort, string> = {
  read: "Cut short: the user wanted their message read now, so this call was stopped before it had a result. Nothing is wrong with it and nothing was changed.",
  wait: "Cut short: the user wanted their message read now, so the waiting was stopped. What it waited for keeps running.",
};
const cutShortResult = (kind: CutShort): ToolResult =>
  declined(`${ENDED[kind]} Read their message first; the same call may be made again if it is still needed.`, { cutShort: true });

/** The result of a call the step had not begun. */
export const notBegunResult = (): ToolResult =>
  declined("Not run: the user wanted their message read before this call began, so nothing was done. Read their message first; the call may be made again if it still fits.", { cutShort: true });

/** One batch of a chat's calls. */
export interface Step { sessionId: string; canCut: boolean; interrupted(): boolean; dispose(): void }

/** The step these calls are, when the chat's own turn makes them. A worker's
 *  are not the step the user's message waits for. Calls outside an op (the MCP
 *  bridge, one approved from the inbox) are seen, never cut. */
export function beginStep(sessionId: string | undefined, operationId: string | undefined): Step | undefined {
  if (!sessionId || (operationId && !drainsQueue(operationId))) return undefined;
  let interrupted = false;
  const dispose = whileRunning(sessionId, () => { interrupted = true; return null; });
  return { sessionId, canCut: !!operationId, interrupted: () => !!operationId && interrupted, dispose };
}

interface Waiting { endWait?: () => void }
const current = new AsyncLocalStorage<Waiting>();

/** For a tool that waits on work which goes on without it: `end` makes the
 *  running call return now. Call the result once the wait is over. */
export function endWaitWith(end: () => void): () => void {
  const call = current.getStore();
  if (!call) return () => {};
  call.endWait = end;
  return () => { if (call.endWait === end) delete call.endWait; };
}

/** Wait on work that goes on without it, until it is done or Send now ends the
 *  waiting: then undefined. */
export async function waitUnlessSentNow<T>(work: Promise<T>): Promise<{ done: T } | undefined> {
  let over = (): void => {};
  const sentNow = new Promise<undefined>((resolve) => { over = endWaitWith(() => resolve(undefined)); });
  return Promise.race([work.then((done) => ({ done })), sentNow]).finally(() => over());
}

/** Run one call of the step. A call that is cut short has its result at once;
 *  a tool that does not heed the signal reads on with nobody listening. */
export async function runInStep(
  step: Step | undefined,
  call: { name: string; args: Record<string, unknown>; signal?: AbortSignal },
  run: (signal: AbortSignal | undefined) => Promise<ToolResult>,
): Promise<{ result: ToolResult; cut: boolean }> {
  if (!step) return { result: await run(call.signal), cut: false };
  const kind = step.canCut ? cutShortOf(call.name, call.args) : undefined;
  const waiting: Waiting = {};
  const cut = new AbortController();
  const over = whileRunning(step.sessionId, () => {
    if (kind) cut.abort(new Error("the user wanted their message read now"));
    else if (waiting.endWait) waiting.endWait();
    else return call.name.replace(/_+/g, " ").trim();
    return null;
  });
  try {
    if (!kind) return { result: await current.run(waiting, () => run(call.signal)), cut: false };
    const signal = call.signal ? AbortSignal.any([call.signal, cut.signal]) : cut.signal;
    const wasCut = new Promise<"cut">((resolve) => cut.signal.addEventListener("abort", () => resolve("cut"), { once: true }));
    const work = run(signal);
    // Cut, its own end is no news, an error included.
    const first = await Promise.race([work, wasCut]).catch((e: unknown) => { if (cut.signal.aborted) return "cut" as const; throw e; });
    return first === "cut" || cut.signal.aborted ? { result: cutShortResult(kind), cut: true } : { result: first, cut: false };
  } finally {
    over();
  }
}
