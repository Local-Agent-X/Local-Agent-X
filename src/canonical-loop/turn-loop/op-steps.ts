/**
 * A committed op as a list of steps, for watching a run again after it ended:
 * each tool call with what the agent said before making it, what it called
 * with, what came back, and whether the call ran, was refused, or is waiting
 * for the user. Read from the op's own message log, the durable record every
 * run already writes, so there is no second trace to keep in step.
 *
 * The transcript renderer beside this (op-transcript.ts) turns the same rows
 * into prose for a review; this keeps them as steps, and keeps each result
 * whole enough to show what the agent had just read.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { readOpMessages } from "../store.js";
import { isSeededHistoryRow } from "../public/message-ids.js";
import { extractTextContent, opMessageRowToChatParam } from "../chat-runner/message-convert.js";
import { isHarnessRow } from "../../harness-rows.js";
import { toolMessageBlock, toolMessageMetadata, toolMessageStatus, type CarriedToolMessage } from "../../tool-execution/tool-message-carry.js";
import { redactKnownSecrets } from "../../sanitize.js";
import { redactString } from "../../ops/redactor.js";

/** What a result may be cut to. Redaction runs before the cut. */
const RESULT_CHARS = 20_000;
const ARGS_CHARS = 8_000;
const SAID_CHARS = 4_000;

/** The line the result screen puts on output that carries a planted-looking
 *  instruction (tool-execution/injection-exposure.ts injectionNote). */
const INJECTION_NOTE_HEAD = "⚠ This output contains text shaped like an instruction";
/** The card reason a call gets when it follows such output. */
const AFTER_INJECTION = "looked like an injected instruction";

export interface OpStep {
  index: number;
  toolCallId: string;
  tool: string;
  /** The call's arguments as JSON text, secrets removed. */
  args: string;
  /** What the agent wrote before this call: its own account of why. A claim,
   *  not a fact. Empty when it called without a word, and on every call after
   *  the first of one message. */
  said: string;
  /** How the call ended; "pending" when the op ended before it returned. */
  status: string;
  /** What came back, secrets removed. */
  result: string;
  /** Why it did not run on its own, when it did not: the layer that stopped
   *  it and its reason. */
  refusal?: { layer: string; reason: string };
  /** The inbox item the call is waiting in for the user's yes. */
  waitingIn?: string;
  /** This step's output carried text that looks like a planted instruction. */
  carriedInjection: boolean;
  /** This call was held because the run had read such text before it. */
  heldAfterInjection: boolean;
}

export interface OpReplay {
  /** What the op was asked to do. */
  task: string;
  steps: OpStep[];
  /** The agent's last words: its report. */
  report: string;
  /** The first step that carried a planted-looking instruction, or was held
   *  because of one: where to start looking. -1 when there is none. */
  firstFlagged: number;
}

function clean(text: string, max: number): string {
  const redacted = redactKnownSecrets(redactString(text).redacted);
  return redacted.length > max ? `${redacted.slice(0, max)}… [${redacted.length - max} more characters]` : redacted;
}

function finish(step: OpStep, message: ChatCompletionMessageParam): void {
  const carried = message as CarriedToolMessage;
  const text = extractTextContent(message.content);
  const block = toolMessageBlock(carried);
  const metadata = toolMessageMetadata(carried);
  step.status = toolMessageStatus(carried);
  step.result = clean(text, RESULT_CHARS);
  if (block) {
    step.refusal = { layer: block.layer, reason: clean(block.reason, SAID_CHARS) };
    if (block.deferredTo) step.waitingIn = block.deferredTo;
  }
  const reported = metadata?.injection as { score?: unknown } | undefined;
  step.carriedInjection = text.includes(INJECTION_NOTE_HEAD) || (typeof reported?.score === "number" && reported.score > 0);
  step.heldAfterInjection = text.includes(AFTER_INJECTION) || (block?.reason.includes(AFTER_INJECTION) ?? false);
}

/** The op's steps, in the order they happened. Empty for an op with no record. */
export function readOpSteps(opId: string): OpReplay {
  const steps: OpStep[] = [];
  const byCall = new Map<string, OpStep>();
  let task = "";
  let report = "";
  for (const row of readOpMessages(opId)) {
    if (isSeededHistoryRow(row.messageId)) continue;
    const message = opMessageRowToChatParam(row);
    if (!message || isHarnessRow(message)) continue;
    if (message.role === "user") {
      if (!task) task = clean(extractTextContent(message.content), SAID_CHARS);
    } else if (message.role === "assistant") {
      const said = clean(extractTextContent(message.content), SAID_CHARS);
      const calls = "tool_calls" in message && Array.isArray(message.tool_calls) ? message.tool_calls : [];
      if (calls.length === 0) { if (said) report = said; continue; }
      calls.forEach((call, i) => {
        if (call.type !== "function") return;
        const step: OpStep = {
          index: steps.length, toolCallId: call.id, tool: call.function.name, args: clean(call.function.arguments ?? "", ARGS_CHARS),
          said: i === 0 ? said : "", status: "pending", result: "", carriedInjection: false, heldAfterInjection: false,
        };
        steps.push(step);
        byCall.set(call.id, step);
      });
    } else if (message.role === "tool") {
      const step = byCall.get(message.tool_call_id);
      if (step) finish(step, message);
    }
  }
  return { task, steps, report, firstFlagged: steps.findIndex((step) => step.carriedInjection || step.heldAfterInjection) };
}
