/**
 * The shell calls a finished run made, read from its transcript: each command
 * as its tool's row names the argument, and how the call came back. The
 * transcript is the harness's own record of the run (tool results are written
 * by the pipeline, not by the model), so what a run says it showed can be
 * checked against what it ran: a refusal it reports (claimed-refusals.ts), a
 * break a reviewer says its probe shows (skeptic.ts).
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { policyRowOf } from "../../tool-registry.js";
import { toolMessageBlock, toolMessageMetadata, toolMessageStatus, type CarriedToolMessage } from "../../tool-execution/tool-message-carry.js";
import type { ToolResultStatus } from "../../types.js";

export interface RunShellCall {
  command: string;
  /** What came back, as the run saw it. */
  output: string;
  status: ToolResultStatus;
  /** The command's exit code, when it exited. */
  exitCode?: number;
  /** The harness refused the call. */
  refused: boolean;
}

/** The command a shell call ran, from its row's declared argument. */
function commandOf(name: string, rawArgs: string): string | null {
  const arg = policyRowOf(name)?.shellCommand?.arg;
  if (!arg) return null;
  try {
    const value = (JSON.parse(rawArgs) as Record<string, unknown>)[arg];
    return typeof value === "string" ? value : null;
  } catch { return null; }
}

export function shellCallsOf(transcript: readonly ChatCompletionMessageParam[]): RunShellCall[] {
  const commands = new Map<string, string>();
  const calls: RunShellCall[] = [];
  for (const m of transcript) {
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const call of m.tool_calls) {
        if (call.type !== "function") continue;
        const command = commandOf(call.function.name, call.function.arguments);
        if (command) commands.set(call.id, command);
      }
    }
    if (m.role !== "tool") continue;
    const command = commands.get(m.tool_call_id);
    if (!command) continue;
    const message = m as CarriedToolMessage;
    const exitCode = toolMessageMetadata(message)?.exit_code;
    calls.push({
      command,
      output: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
      status: toolMessageStatus(message),
      ...(typeof exitCode === "number" ? { exitCode } : {}),
      refused: toolMessageBlock(message) !== undefined,
    });
  }
  return calls;
}

/** A command as written, for matching one named in a report to one run. */
export function sameCommand(a: string, b: string): boolean {
  const squash = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  const [x, y] = [squash(a), squash(b)];
  return x.length > 0 && y.length > 0 && (x.includes(y) || y.includes(x));
}
