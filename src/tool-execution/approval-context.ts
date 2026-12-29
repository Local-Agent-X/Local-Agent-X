import type { SecurityLayer } from "../security/index.js";
import type { ToolDefinition } from "../types.js";
import { redactString } from "../ops/redactor.js";
import { lastBrowserPageUrl } from "../browser/site-provenance.js";
import { destinationSpecsOf, shellCommandArg, shellCommandOf } from "../tool-registry.js";
import type { ToolCallContext } from "./context.js";
import { withoutEvidence } from "../memory/evidence-args.js";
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
export function describeCallForCard(tool: ToolDefinition | undefined, toolName: string, args: Record<string, unknown>, page = ""): CallWords {
  const command = shellCommandOf(toolName, args);
  if (command !== undefined) {
    const shown = command.length > LINE_COMMAND_CHARS ? `${command.slice(0, LINE_COMMAND_CHARS)}…` : command;
    return { line: `Run command: "${shown}"`, ...sayableAction(`Run command: "${command}"`, args, [shellCommandArg(toolName)!]) };
  }
  const says = tool?.describeCall?.(args);
  const described = says !== undefined && page ? `${says} on ${pageName(page)}` : says;
  return described === undefined ? { line: argsLine(toolName, args) } : { line: described, ...sayableAction(described, withoutEvidence(toolName, args), tool?.describeCallSays?.(args) ?? []) };
}

/** The page a call acts on when its arguments name none: a click, a fill. */
export function pageActedOn(ctx: Pick<ToolCallContext, "tc" | "args" | "sessionId">): string {
  const onThePage = destinationSpecsOf(ctx.tc.name, ctx.args)?.some(({ to }) => to === "browser-page");
  return onThePage && !ctx.args.url && !ctx.args.urls ? lastBrowserPageUrl(ctx.sessionId || "default") : "";
}

const PAGE_CHARS = 120;
/** A page for a card: its site and path. The rest of an address can hold a key. */
function pageName(url: string): string {
  const parsed = URL.canParse(url) ? new URL(url) : null;
  const name = parsed?.host ? `${parsed.host}${parsed.pathname}` : "the open page";
  return name.length > PAGE_CHARS ? `${name.slice(0, PAGE_CHARS)}…` : name;
}

/** Put a call's words on it, for the card it may raise. */
export function noteCallWords(ctx: Pick<ToolCallContext, "tc" | "args" | "sessionId" | "approvalContext" | "approvalAction">, tool: ToolDefinition | undefined): void {
  const { line, sayable } = describeCallForCard(tool, ctx.tc.name, ctx.args, pageActedOn(ctx));
  ctx.approvalContext = line;
  ctx.approvalAction = sayable;
}

/** The line alone, for a caller that shows it and takes no answer to it. */
export function buildApprovalContext(tool: ToolDefinition | undefined, toolName: string, args: Record<string, unknown>): string {
  return describeCallForCard(tool, toolName, args).line;
}

/** The line for a tool with no describeCall: its name and raw arguments, without
 *  the quote a memory save rests on, which could fill it. */
export function argsLine(toolName: string, args: Record<string, unknown>): string {
  return `${toolName}: ${JSON.stringify(withoutEvidence(toolName, withoutInternalArgs(args))).slice(0, 80)}`;
}

/**
 * The sentence, then every argument by name but those the tool declares its
 * sentence says (`said`): a file's folder, a copied-in recipient, a message's
 * text. Never worked out from the sentence: a subject that quotes an address
 * would then hide the recipient it names. None when an argument is structured
 * data nobody can say, or when what would be said holds a secret.
 */
function sayableAction(sentence: string, args: Record<string, unknown>, said: readonly string[]): { sayable?: string } {
  const rest: string[] = [];
  for (const [name, value] of Object.entries(withoutInternalArgs(args))) {
    if (value === undefined || value === null || value === "") continue;
    const values = Array.isArray(value) ? value : [value];
    if (values.some((one) => typeof one === "object" && one !== null)) return {};
    if (!said.includes(name)) rest.push(`${name.replace(/_/g, " ")}: ${values.join(", ")}`);
  }
  const whole = [sentence, ...rest].join("; ");
  return redactString(whole).redacted === whole ? { sayable: whole } : {};
}
