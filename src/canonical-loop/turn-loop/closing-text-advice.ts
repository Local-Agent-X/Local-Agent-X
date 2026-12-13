/**
 * The advice every check that reads the agent's closing words gives back:
 * named-next-step.ts ("I'll check", "the next step is to"), dead-end-close.ts
 * ("I haven't built it", "still blocked"), the announced-only nudge in
 * empty-turn-termination.ts, and wrap_up's refusals (tools/wrap-up.ts).
 *
 * Those checks know only which words the reply holds, never why they are
 * there. "Say the word and I'll delete it" matches the same pattern as "I'll
 * run the tests next", and on the coding set (qwen4, 2026-12-12) a note that
 * said "Take it now" turned two such offers to the user into deletes the user
 * never approved. So no note built on those words instructs one move: each
 * states what it saw and gives this advice, which holds whatever the reason,
 * and the agent, which knows the reason, picks.
 */

/** Where the note lands: a reply in prose that ended the turn, or a wrap_up call it refused. */
export type ClosingSurface = "reply" | "wrap_up";

/** Advice for a note that read only the agent's words. `stuck` adds the option for a request that is not done. */
export function closingTextAdvice(surface: ClosingSurface, stuck?: string): string {
  const ask = surface === "wrap_up" ? "in `ask`" : "as the last line of your reply";
  const asIs = surface === "wrap_up" ? "call wrap_up again as it is" : "say so in one line";
  const options = [
    "- It is yours to do now and nothing stops you: do it now, with tool calls.",
    `- It waits on the user (an offer, a choice, an approval, something only they can do): do not do it. Ask them in one plain question ${ask}.`,
    ...(stuck ? [`- It is part of the request and stuck: ${stuck}`] : []),
    `- It is already done, or was never part of the request: ${asIs}.`,
  ];
  const close = surface === "wrap_up" ? "\nThe next wrap_up call closes the turn." : "";
  return `This note reads only your words, not why you wrote them. Pick what fits:\n${options.join("\n")}${close}`;
}
