/**
 * What happens when a spawned worker finishes after its chat's turn has ended
 * (`agent_spawn`'s `when_done` argument).
 *
 * Only the agent that starts a worker knows whether it will act on the report
 * (fix what a review found, fit a part in) or whether the report is the answer
 * the user asked for. The harness cannot tell the two apart afterwards: a chat
 * with no plan open looks the same in both. Waking it every time re-reads the
 * whole conversation to say what the user already has in front of them; never
 * waking it left a chat idle with a review's findings until the user wrote
 * "go on" (2026-12-23). So the agent says which, in the call that starts the
 * worker, where saying it costs nothing, and the wake follows what it said
 * (agency/handler-completion.ts, ops/op-report-wake.ts).
 *
 * Required, with no default: a default would be the harness guessing.
 */
export const WHEN_DONE = ["wake_me", "tell_user"] as const;
export type WhenDone = (typeof WHEN_DONE)[number];

/** The schema property. Listed in `required`. Short enough that the medium
 *  and weak tiers get it whole (tools/tier-tool-set.ts cuts a longer one to
 *  its first sentence, which would leave them the two names and no meaning). */
export const WHEN_DONE_PARAMETER = {
  type: "string",
  enum: [...WHEN_DONE],
  description: "wake_me: you will act on its report, so you are called with it. tell_user: its report is the answer; you are not.",
} as const;

export function whenDoneFromArg(raw: unknown): { whenDone: WhenDone } | { error: string } {
  if ((WHEN_DONE as readonly unknown[]).includes(raw)) return { whenDone: raw as WhenDone };
  return {
    error: "when_done must be `wake_me` (you will act on the worker's report, so you are called with it when it finishes) " +
      "or `tell_user` (its report is the answer: the user sees it and you are not called again for it).",
  };
}

/** The line of agent_spawn's result that says what was arranged, so the agent
 *  knows, in the turn that started the worker, whether a report is coming to it. */
export function whenDoneLine(whenDone: WhenDone): string {
  return whenDone === "wake_me"
    ? "When it finishes: you are called with its report (or it comes with your next tool results, if you are still working)."
    : "When it finishes: the user sees its report and you are not called again for it, unless it fails or your plan still has open steps. Its report is yours to read on the user's next message.";
}
