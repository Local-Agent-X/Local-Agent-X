/**
 * A provider's own web search (turn-loop/provider-search-record.ts) as the
 * chat's tool events: a start and an end under LAX's search tool's name, so every
 * chat surface draws it the way it draws LAX's own search, with no event of
 * its own to learn. It has already run when it is reported, so the two arrive
 * together. A reloaded chat draws the same pair from the step's session row
 * (memory/session-ui-projection.ts).
 */
import type { ServerEvent } from "../../types.js";
import { LAX_SEARCH_TOOL, PROVIDER_SEARCH_RESULT } from "../../providers/provider-web-search.js";

/** The stream marker as a start and an end, or null when the chunk carries none. */
export function providerSearchEvents(raw: unknown): ServerEvent[] | null {
  if (!raw || typeof raw !== "object") return null;
  const { id, args } = raw as { id?: unknown; args?: unknown };
  if (typeof id !== "string" || id.length === 0) return null;
  const now = Date.now();
  return [
    { type: "tool_start", toolName: LAX_SEARCH_TOOL, toolCallId: id, args: args && typeof args === "object" ? args : {}, startedAt: now },
    { type: "tool_end", toolName: LAX_SEARCH_TOOL, toolCallId: id, result: PROVIDER_SEARCH_RESULT, allowed: true, status: "ok" },
  ];
}
