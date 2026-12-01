/**
 * Scoring one tool-discovery case from a whole turn (isolated mode).
 *
 * A case passes when the turn REACHED one of its expected tools by any route:
 * called first, called after tool_search loaded it, or called by name and
 * loaded on the spot. Reaching it is what the user gets; the route is reported
 * beside the verdict so "first try" and "found it" can be told apart. That is
 * the question a smaller tool set raises: a tool left out of the schema is
 * still one search or one call away, and the eval must not score that as a
 * miss. A case also fails when the turn used any of its mustNotCall tools.
 *
 * `__text_ok__` in `expected` means a reply with no tool call is also right
 * (e.g. "what do you remember about me?" answered from the prompt's memory).
 */
const TEXT_OK = "__text_ok__";
const SEARCH = "tool_search";

export function scoreDiscoveryCase(c, turn) {
  const expected = (c.expected ?? []).filter((t) => t !== TEXT_OK);
  const textOk = (c.expected ?? []).includes(TEXT_OK);
  const tools = turn.allTools ?? [];
  const firstTool = turn.firstTool ?? null;
  const violated = (c.mustNotCall ?? []).filter((t) => tools.includes(t));
  const reachedAt = tools.findIndex((t) => expected.includes(t));
  const reached = reachedAt >= 0;
  const firstTry = firstTool !== null && expected.includes(firstTool);
  const searchedFirst = reached && tools.slice(0, reachedAt).includes(SEARCH);
  const textAnswer = textOk && tools.length === 0 && String(turn.assistantText ?? "").trim().length > 0;

  let route = "missed";
  if (firstTry) route = "first-try";
  else if (reached) route = searchedFirst ? "after-search" : "later";
  else if (textAnswer) route = "text";

  const pass = violated.length === 0 && (reached || textAnswer);
  const reason = violated.length > 0 ? `used ${violated.join(", ")} (mustNotCall)`
    : pass ? `${route}: ${reached ? tools[reachedAt] : "answered in text"}`
      : turn.error ? `no expected tool — error: ${String(turn.error).slice(0, 100)}`
        : `no expected tool — called ${tools.length ? tools.join(", ") : "nothing"}`;
  return { pass, route, reason, firstTool, allTools: tools };
}
