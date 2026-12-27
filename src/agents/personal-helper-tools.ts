/**
 * The two tools that run a personal agent's helper scripts
 * (personal-helpers.ts):
 *
 *   helper_read - a helper the user registered as only reading (what is on
 *                 the calendar, the cards on a board). Never asks.
 *   helper_run  - a helper registered as changing something (an event, a
 *                 card). A change in a connected service: the agent's
 *                 permissions decide whether it asks first.
 *
 * The split is the risk class, which lives on each tool's policy row: one tool
 * whose risk depended on its arguments would leave every approval rule
 * guessing. Each refuses a helper of the other kind, so a changing helper can
 * never run under the reading tool's "never asks".
 *
 * Only the calling agent's own helpers run. Its result is outside content.
 */
import type { ToolDefinition, ToolResult } from "../types.js";
import { AgentTemplateStore } from "../agent-store/index.js";
import { wrapExternalContent } from "../sanitize.js";
import { boundAgentOf } from "../session/agent-binding.js";
import { sessionIdOf } from "../tool-execution/internal-args.js";
import { isPersonalAgent } from "./personal.js";
import { HELPER_ARG_CHARS_MAX, HELPER_ARGS_MAX, HelperError, runAgentHelper } from "./personal-helpers.js";
import type { PersonalAgentHelper } from "./types.js";

const INPUT_CHARS_MAX = 100_000;
const err = (content: string): ToolResult => ({ content, isError: true });

/** The calling agent's helpers of one kind. */
function helpersOf(args: Record<string, unknown>, changes: boolean): PersonalAgentHelper[] | null {
  const agentId = boundAgentOf(sessionIdOf(args));
  const template = agentId ? AgentTemplateStore.getInstance().get(agentId) : null;
  if (!isPersonalAgent(template)) return null;
  return (template.personal.helpers ?? []).filter((helper) => helper.changes === changes);
}

function readArgs(args: Record<string, unknown>): string[] | string {
  const list = args.args ?? [];
  if (!Array.isArray(list) || list.some((arg) => typeof arg !== "string")) return "`args` is a list of strings";
  if (list.length > HELPER_ARGS_MAX) return `at most ${HELPER_ARGS_MAX} args`;
  if (list.some((arg: string) => arg.length > HELPER_ARG_CHARS_MAX)) return `each arg is at most ${HELPER_ARG_CHARS_MAX} characters`;
  return list as string[];
}

function helperTool(name: "helper_read" | "helper_run", changes: boolean): ToolDefinition {
  return {
    name,
    description: changes
      ? "Run one of your helper scripts that CHANGES something (adds an event, moves a card). The user registered each one in your settings, with the keys it needs; you pass the helper's name and its arguments. Use helper_read for a helper that only reads."
      : "Run one of your helper scripts that only READS (what is on a calendar, the cards on a board). The user registered each one in your settings, with the keys it needs; you pass the helper's name and its arguments. Use helper_run for a helper that changes something.",
    parameters: {
      type: "object",
      properties: {
        helper: { type: "string", description: "The helper's name, as your instructions list it" },
        args: { type: "array", items: { type: "string" }, description: "Its command-line arguments, one string each (no shell: quoting is not needed)" },
        input: { type: "string", description: "Text to hand the helper on its standard input, if it reads any" },
      },
      required: ["helper"],
    },
    async execute(args: Record<string, unknown>): Promise<ToolResult> {
      const helpers = helpersOf(args, changes);
      if (!helpers) return err(`${name} runs a personal agent's own helpers; this chat is not a personal agent's.`);
      const helper = helpers.find((candidate) => candidate.name === String(args.helper ?? "").trim());
      if (!helper) {
        const names = helpers.map((candidate) => candidate.name);
        return err(`No helper named "${String(args.helper ?? "")}" for ${name}. Yours: ${names.length ? names.join(", ") : "none"}${changes ? "" : " (a helper that changes something runs with helper_run)"}.`);
      }
      const argv = readArgs(args);
      if (typeof argv === "string") return err(argv);
      const input = typeof args.input === "string" ? args.input : undefined;
      if (input !== undefined && input.length > INPUT_CHARS_MAX) return err(`input is at most ${INPUT_CHARS_MAX} characters`);
      try {
        const run = await runAgentHelper(helper, argv, input);
        const status = run.timedOut ? "it was stopped after running too long" : `it exited with code ${run.exitCode}`;
        return {
          content: `Helper "${helper.name}": ${status}.\n${wrapExternalContent(run.output || "(no output)", `helper:${helper.name}`)}`,
          metadata: { helper: helper.name, exitCode: run.exitCode, timedOut: run.timedOut, ...(run.exitCode !== 0 && run.output ? { remote_text: true } : {}) },
          ...(run.exitCode === 0 ? {} : { isError: true }),
        };
      } catch (e) {
        if (e instanceof HelperError) return err(e.message);
        throw e;
      }
    },
  };
}

export function createPersonalHelperTools(): ToolDefinition[] {
  return [helperTool("helper_read", false), helperTool("helper_run", true)];
}
