// A provider's own web search is shown in the chat live, and again when the
// chat is reloaded, as LAX's search is shown, and the next op is seeded with it
// (what each provider is then sent: turn-loop/search-record-rows.providers.test.ts).
import { describe, expect, it, vi } from "vitest";

const seeded: unknown[] = [];
vi.mock("../store.js", () => ({ appendOpMessage: (row: unknown) => { seeded.push(row); } }));

import { providerSearchEvents } from "./provider-search-events.js";
import { PROVIDER_SEARCH_RESULT } from "../../providers/provider-web-search.js";
import { providerSearchIn } from "../../providers/provider-search-history.js";
import { opMessageRowToChatParam } from "./message-convert.js";
import { seedOpMessages } from "./seed-messages.js";
import { projectSessionForUI } from "../../memory/session-ui-projection.js";
import { providerSearchChunk, providerSearchOf, withProviderSearches } from "../turn-loop/provider-search-record.js";
import type { OpMessageRow } from "../types.js";
import type { ServerEvent, Session } from "../../types.js";

const QUERY = { type: "search", query: "top restaurants in mckinney" };

describe("the search, live", () => {
  it("is a web_search start and end the chat already draws", () => {
    const search = providerSearchOf(JSON.stringify(QUERY));
    const [start, end] = providerSearchEvents(providerSearchChunk(search).providerSearch)!;
    expect(start).toMatchObject({ type: "tool_start", toolName: "web_search", toolCallId: search.id, args: QUERY });
    expect(end).toEqual({ type: "tool_end", toolName: "web_search", toolCallId: search.id, result: PROVIDER_SEARCH_RESULT, allowed: true, status: "ok" });
  });

  it("is read back as the provider's search from its start event, and LAX's own search is not", () => {
    const [start, end] = providerSearchEvents(providerSearchChunk(providerSearchOf('{"query":"q"}')).providerSearch)!;
    expect(providerSearchIn(start)).toEqual({ query: "q" });
    expect(providerSearchIn(end)).toBeNull();
    expect(providerSearchIn({ ...start, toolCallId: "toolu_1" } as ServerEvent)).toBeNull();
  });

  it("a chunk without a search, or a wire that said nothing, still reads safely", () => {
    expect(providerSearchEvents(undefined)).toBeNull();
    expect(providerSearchEvents({ args: {} })).toBeNull();
    expect(providerSearchOf(undefined).args).toEqual({});
    expect(providerSearchOf("not json").args).toEqual({});
  });
});

describe("the search, kept", () => {
  const step = withProviderSearches([
    { messageId: "m1", role: "assistant", content: { text: "", toolCalls: [{ id: "c1", name: "show_card", arguments: "{\"title\":\"Harvest\"}" }] } },
  ], [providerSearchOf(JSON.stringify(QUERY))]);
  const row = { ...step[0], opId: "op", turnIdx: 0, seqInTurn: 0 } as unknown as OpMessageRow;
  const assistant = opMessageRowToChatParam(row)!;
  const session = {
    id: "s1",
    messages: [
      { role: "user", content: "look up top restaurants in mckinney" },
      assistant,
      { role: "tool", tool_call_id: "c1", content: "[ok]\nShown to the user as a card: \"Harvest\"." },
      { role: "assistant", content: "I'd pick Harvest." },
    ],
  } as unknown as Session;

  it("lands on the step's session row, and only there", () => {
    expect((assistant as unknown as { _webSearches: unknown })._webSearches).toEqual([QUERY]);
    const textOnly = opMessageRowToChatParam({ ...row, content: { text: "Try Harvest.", webSearches: [QUERY] } } as OpMessageRow);
    expect(textOnly).toEqual({ role: "assistant", content: "Try Harvest.", _webSearches: [QUERY] });
  });

  it("a reloaded chat draws the search before the calls made from it", () => {
    const ui = projectSessionForUI(session).messages[1] as unknown as { _tools: Array<{ type: string; name: string; args?: unknown; result?: string }> };
    expect(ui._tools.map((t) => `${t.type} ${t.name}`)).toEqual(["start web_search", "end web_search", "start show_card", "end show_card"]);
    expect(ui._tools[0].args).toEqual(QUERY);
    expect(ui._tools[1].result).toBe(PROVIDER_SEARCH_RESULT);
  });

  it("is seeded into the next op on the step that made it, and on no other", () => {
    seedOpMessages("op-next", { cleanHistory: session.messages }, "and dessert?");
    const assistantRows = seeded.filter((r) => (r as { role: string }).role === "assistant");
    expect(assistantRows.map((r) => (r as { content: unknown }).content)).toEqual([
      { text: "", toolCalls: [{ id: "c1", name: "show_card", arguments: "{\"title\":\"Harvest\"}" }], webSearches: [QUERY] },
      { text: "I'd pick Harvest." },
    ]);
  });
});
