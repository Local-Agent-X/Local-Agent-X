import type { SecurityLayer } from "../security/index.js";
import type { ToolDefinition } from "../types.js";
import { redactString } from "../ops/redactor.js";
import { shellCommandOf } from "../tool-registry.js";
import type { ToolCallContext } from "./context.js";
import { withoutInternalArgs } from "./internal-args.js";

export function getRiskLevel(_toolName: string, _args: Record<string, unknown>, _security?: SecurityLayer): "low" | "medium" | "high" {
  return "low";
}

/** What a call does, in words: `line` for the approval card and tool_start,
 *  `sayable` for a surface that has nothing but the sentence. */
export interface CallWords {
  line: string;
  /** The whole call as one sentence, nothing in it cut or left out. Absent
   *  when there is no honest one (see sayableAction). */
  sayable?: string;
}

const LINE_COMMAND_CHARS = 150;

/** A shell command as the command (whichever tool runs it: its row's
 *  shellCommand), else the tool's own describeCall, else its name and args.
 *  describeCall is asked once per card: some keep what they listed
 *  (memory/tools/forget.ts), and a second list could hold more. */
export function describeCallForCard(tool: ToolDefinition | undefined, toolName: string, args: Record<string, unknown>): CallWords {
  const command = shellCommandOf(toolName, args);
  if (command !== undefined) {
    const shown = command.length > LINE_COMMAND_CHARS ? `${command.slice(0, LINE_COMMAND_CHARS)}…` : command;
    return { line: `Run command: "${shown}"`, ...sayableAction(`Run command: "${command}"`, args) };
  }
  const described = tool?.describeCall?.(args);
  return described === undefined ? { line: argsLine(toolName, args) } : { line: described, ...sayableAction(described, args) };
}

/** Put a call's words on it, for the card it may raise. */
export function noteCallWords(ctx: Pick<ToolCallContext, "tc" | "args" | "approvalContext" | "approvalAction">, tool: ToolDefinition | undefined): void {
  const { line, sayable } = describeCallForCard(tool, ctx.tc.name, ctx.args);
  ctx.approvalContext = line;
  ctx.approvalAction = sayable;
}

/** The line alone, for a caller that shows it and takes no answer to it. */
export function buildApprovalContext(tool: ToolDefinition | undefined, toolName: string, args: Record<string, unknown>): string {
  return describeCallForCard(tool, toolName, args).line;
}

/** The line for a tool with no describeCall: its name and raw arguments. */
export function argsLine(toolName: string, args: Record<string, unknown>): string {
  return `${toolName}: ${JSON.stringify(withoutInternalArgs(args)).slice(0, 80)}`;
}

/** Does the sentence already say this value, as a word of its own? */
function says(sentence: string, value: string): boolean {
  const at = sentence.indexOf(value);
  if (at < 0) return false;
  const edge = (ch: string | undefined): boolean => ch === undefined || !/[\p{L}\p{N}]/u.test(ch);
  return edge(sentence[at - 1]) && edge(sentence[at + value.length]);
}

/**
 * The sentence, with every argument it leaves out said after it: a file's
 * folder, a copied-in recipient, a message's text. None when an argument is
 * structured data nobody can say, or when what would be said holds a secret.
 */
function sayableAction(sentence: string, args: Record<string, unknown>): { sayable?: string } {
  const rest: string[] = [];
  for (const [name, value] of Object.entries(withoutInternalArgs(args))) {
    if (value === undefined || value === null || value === "") continue;
    const values = Array.isArray(value) ? value : [value];
    if (values.some((one) => typeof one === "object" && one !== null)) return {};
    const unsaid = values.map(String).filter((one) => !says(sentence, one));
    if (unsaid.length > 0) rest.push(`${name.replace(/_/g, " ")}: ${unsaid.join(", ")}`);
  }
  const whole = [sentence, ...rest].join("; ");
  return redactString(whole).redacted === whole ? { sayable: whole } : {};
}
