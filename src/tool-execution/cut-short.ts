/**
 * What Send now does to the tool calls of a step (agent-loop/step-interrupt.ts).
 *
 * A call is ended only when its policy row says that does no harm (`cutShort`)
 * and the row's other facts agree for this very call: it only reads, commits
 * nothing, and is not paid for each time. Every other call, one nothing is known
 * of included, runs to its end. A tool that waits on work going on elsewhere (a shell command, a
 * worker) can end the wait itself ({@link endWaitWith}). Calls the step had not
 * begun are not begun. Each call keeps its one result, which says so.
 *
 * Nor are they once a command of the step has moved to the background
 * (tools/shell-handoff.ts), for whatever reason: they were asked for in order,
 * and one may rest on what that command has not done yet.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { injectIdsToRead } from "../agent-loop/inject-queue.js";
import { resolveServiceKey } from "../auth/service-key.js";
import { whileRunning } from "../agent-loop/step-interrupt.js";
import { isCommittingCall } from "../committing-tool-check.js";
import { drainsQueue } from "../session/turn-order.js";
import { fromInbox } from "./deferred-call.js";
import { hasBegun } from "./side-effect-journal.js";
import { isReadOnlyCall, policyRowOf } from "../tool-registry.js";
import type { ToolResult } from "../types.js";
import { NOT_DONE_TEXT } from "../drive-mode/barge-in.js";
import { declined } from "../tools/result-helpers.js";

type CutShort = "read" | "wait";

/** How this call may be ended early, or undefined: it may not. */
export function cutShortOf(name: string, args: Record<string, unknown>): CutShort | undefined {
  const row = policyRowOf(name);
  if (row?.paidWithKey && resolveServiceKey(row.paidWithKey)) return undefined;
  const kind = row?.cutShort;
  return kind && isReadOnlyCall(name, args) && !isCommittingCall(name, args) ? kind : undefined;
}

const ENDED: Record<CutShort, string> = {
  read: "Cut short: the user wanted their message read now, so this call was stopped before it had a result. Nothing is wrong with it and nothing was changed.",
  wait: "Cut short: the user wanted their message read now, so the waiting was stopped. What it waited for keeps running.",
};
const cutShortResult = (kind: CutShort): ToolResult =>
  declined(`${ENDED[kind]} Read their message first; the same call may be made again if it is still needed.`, { cutShort: true });

/** Why a step begins no more calls: the user's message is to be read, a command
 *  moved to the background for another reason, or the user spoke in Handler mode
 *  (drive-mode/barge-in.ts). */
type EndOfStep = "message" | "command" | "spoke";
const NOT_BEGUN: Record<EndOfStep, string> = {
  message: "Not run: the user wanted their message read before this call began, so nothing was done. Read their message first; the call may be made again if it still fits.",
  command: "Not run: a command before it in this step moved to the background and has not ended, so nothing was done. If this call needs what that command does, make it again once process_status says the command ended well; if not, make it again now.",
  spoke: NOT_DONE_TEXT,
};
/** Added for a message a command moved for: that one is not done either. */
const STILL_RUNS = " A command before it in this step moved to the background and has not ended: if this call needs what that command does, make it again only once process_status says the command ended well.";

/** One batch of calls. `chat`: whose turn makes them, when it is a chat's own. */
export interface Step { chat?: string; canCut: boolean; ended?: EndOfStep; commandRuns?: boolean; dispose(): void }

/** A provider that runs the tools itself makes each call of its step a batch of
 *  its own (the MCP bridge), so what ended the step is kept by chat: the message
 *  a command moved for, until it is read. */
const movedFor = new Map<string, string>();

/** The step these calls are. A worker's are not the step the user's message
 *  waits for. Calls outside an op (the MCP bridge, one approved from the inbox)
 *  are seen, never cut. */
export function beginStep(sessionId: string | undefined, operationId: string | undefined): Step {
  if (!sessionId || (operationId && !drainsQueue(operationId))) return { canCut: false, dispose: () => {} };
  const step: Step = { chat: sessionId, canCut: !!operationId, dispose: whileRunning(sessionId, () => { if (operationId) step.ended = "message"; return null; }) };
  if (!operationId) {
    const message = movedFor.get(sessionId);
    if (message !== undefined && injectIdsToRead(sessionId).includes(message)) { step.ended = "message"; step.commandRuns = true; }
    else movedFor.delete(sessionId);
  }
  return step;
}

/** What a call the step no longer begins gets, or undefined: it goes on. One
 *  the owner approved from the inbox is their own word, and no part of a step;
 *  one begun before a restart has a result, or an end nobody knows, to tell. */
export function notBegun(ctx: { step?: Step; operationId?: string; tc: { id: string } }): ToolResult | undefined {
  const ended = ctx.step?.ended;
  if (!ended || fromInbox(ctx) || hasBegun(ctx.operationId, ctx.tc.id)) return undefined;
  return declined(NOT_BEGUN[ended] + (ended === "message" && ctx.step?.commandRuns ? STILL_RUNS : ""), { cutShort: true });
}

/** A command that moved is not done. Read from its result, so that one a
 *  restart gives back again (side-effect-journal.ts) ends its step too. */
function endAfterMove(step: Step, result: ToolResult): void {
  if (result.metadata?.moved_to_background !== true) return;
  const forMessage = result.metadata.moved_because === "send-now";
  step.commandRuns = true;
  step.ended ??= forMessage ? "message" : "command";
  if (!forMessage || !step.chat || step.canCut) return;
  const [message] = injectIdsToRead(step.chat);
  if (message !== undefined) movedFor.set(step.chat, message);
}

/** How to end the waits the running call has going. Every call has its own: a
 *  worker is started inside the call that waits for it, and its calls must not
 *  add to, or take from, what ends that one's wait. */
const current = new AsyncLocalStorage<Set<() => void>>();

/** For a tool that waits on work which goes on without it: `end` makes the
 *  running call return now. Call the result once the wait is over. */
export function endWaitWith(end: () => void): () => void {
  const waits = current.getStore();
  waits?.add(end);
  return () => { waits?.delete(end); };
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
  step: Step,
  call: { name: string; args: Record<string, unknown>; signal?: AbortSignal },
  run: (signal: AbortSignal | undefined) => Promise<ToolResult>,
): Promise<{ result: ToolResult; cut: boolean }> {
  const waits = new Set<() => void>();
  const ran = await current.run(waits, () => runCuttable(step, call, run, waits));
  endAfterMove(step, ran.result);
  return ran;
}

async function runCuttable(...[step, call, run, waits]: [...Parameters<typeof runInStep>, Set<() => void>]): ReturnType<typeof runInStep> {
  if (!step.chat) return { result: await run(call.signal), cut: false };
  const kind = step.canCut ? cutShortOf(call.name, call.args) : undefined;
  const cut = new AbortController();
  const over = whileRunning(step.chat, () => {
    if (kind) cut.abort(new Error("the user wanted their message read now"));
    else if (waits.size > 0) for (const end of [...waits]) end();
    else return policyRowOf(call.name)?.blurb?.does.replace(/\.$/, "") ?? "";
    return null;
  });
  try {
    if (!kind) return { result: await run(call.signal), cut: false };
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
