/**
 * A worker's brief, from fields: the goal, what done looks like, what is
 * ruled out, and what to report. A worker cannot see the conversation that
 * started it, so a brief that leaves these out leaves the worker to guess
 * them; `agent_spawn` took free text only, and done-when, ruled-out and the
 * report's shape were there only when the chat thought to write them
 * (worker parity audit, gap 1).
 *
 * The fields are optional and the task stays the goal: a short job needs no
 * more. Given, each becomes a labelled section the worker reads in the same
 * place every time.
 */

export interface BriefFields {
  /** The goal: what to do. */
  task: string;
  /** How the worker knows it is finished: a check it can run or observe. */
  doneWhen?: string;
  /** What not to do, and what was already tried and failed. */
  ruledOut?: readonly string[];
  /** What its final message must hold. */
  report?: string;
}

/** The fields' schema, for a spawning tool's parameters. */
export const BRIEF_FIELD_PARAMETERS = {
  done_when: {
    type: "string",
    description: "What done looks like, as a check the worker can run or observe (\"npm test passes and /api/slots refuses a double booking\").",
  },
  ruled_out: {
    type: "array", items: { type: "string" },
    description: "What the worker must not do, and what was already tried and did not work, so it does not try it again.",
  },
  report: {
    type: "string",
    description: "What its final message must hold (\"the files changed and the test output\", \"a table of the vendors with prices and sources\").",
  },
} as const;

/** The fields as the tool call gave them. */
export function briefFieldsFrom(args: Record<string, unknown>, task: string): BriefFields {
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const ruledOut = Array.isArray(args.ruled_out) ? args.ruled_out.map(text).filter((s): s is string => !!s) : [];
  return {
    task,
    ...(text(args.done_when) ? { doneWhen: text(args.done_when) } : {}),
    ...(ruledOut.length ? { ruledOut } : {}),
    ...(text(args.report) ? { report: text(args.report) } : {}),
  };
}

/** The worker's task text: the goal, then each field given, labelled. */
export function composeBrief(fields: BriefFields): string {
  const sections = [
    fields.doneWhen && `## Done when\n${fields.doneWhen}`,
    fields.ruledOut?.length && `## Ruled out\n${fields.ruledOut.map((r) => `- ${r}`).join("\n")}`,
    fields.report && `## Your report\nEnd with a final message that holds: ${fields.report}`,
  ].filter(Boolean);
  return sections.length ? `${fields.task}\n\n${sections.join("\n\n")}` : fields.task;
}
