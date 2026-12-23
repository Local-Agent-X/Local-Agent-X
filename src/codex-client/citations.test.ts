// OpenAI's source markers never reach a chat, a tool call or the next turn:
// each becomes a link, or nothing. The event shapes are the ones captured live
// on the ChatGPT sign-in (gpt-6.2-sol, 2026-12-22).
import { describe, expect, it } from "vitest";
import { SEARCH_BY_LANE, type SearchLane } from "../providers/provider-web-search.js";
import { createCodexStreamState, flushOnAbnormalClose, processCodexEvent } from "./stream-parse.js";
import type { CodexStreamEvent, CodexStreamYield } from "./types.js";

const MARK = "\ue200cite\ue202turn700143view0\ue201";
const PRIVATE_USE = /[\ue200-\ue202]/;

const delta = (text: string, item_id = "msg_1") => ({ type: "response.output_text.delta", delta: text, item_id });
const cites = (start_index: number, end_index: number, url: string, item_id = "msg_1") =>
  ({ type: "response.output_text.annotation.added", item_id, annotation: { type: "url_citation", start_index, end_index, title: "t", url } });
const done = { type: "response.output_text.done", item_id: "msg_1" };

async function run(events: unknown[], dropped = false): Promise<{ text: string; pieces: string[]; calls: Array<{ name: string; arguments: string }> }> {
  const state = createCodexStreamState();
  const out: CodexStreamYield[] = [];
  for (const e of events) for await (const y of processCodexEvent(e as CodexStreamEvent, state, "gpt-6.2-sol")) out.push(y);
  if (dropped) for await (const y of flushOnAbnormalClose(state, "gpt-6.2-sol")) out.push(y);
  const pieces = out.flatMap((y) => (y.type === "text" ? [y.delta] : []));
  return { text: pieces.join(""), pieces, calls: out.flatMap((y) => (y.type === "tool_call" ? [{ name: y.name, arguments: y.arguments }] : [])) };
}

describe("a source marker in text", () => {
  const lead = "The page’s heading is “Example Domain.” ";

  it("split over pieces becomes a link, and no piece shows any of it", async () => {
    const { text, pieces } = await run([
      delta(lead.trimEnd()), delta(" \ue200cite"), delta("\ue202turn700143"), delta("view0"), delta("\ue201"),
      cites(lead.length, lead.length + MARK.length, "https://example.com/"), done,
    ]);
    expect(text).toBe(`${lead}([example.com](https://example.com/))`);
    expect(pieces.some((p) => PRIVATE_USE.test(p))).toBe(false);
  });

  it("with text after it shows that text on the next piece, not at the end", async () => {
    const { pieces } = await run([
      delta(`A ${MARK}`), cites(2, 2 + MARK.length, "https://www.a.com/x_(y)"), delta(". B"), delta("C"),
    ]);
    expect(pieces.join("")).toBe("A ([a.com](https://www.a.com/x_%28y%29)). BC");
  });

  it("that cites two pages links both", async () => {
    const two = "\ue200cite\ue202turn1view0\ue202turn2view0\ue201";
    const { text } = await run([delta(`A ${two}`), cites(2, 2 + two.length, "https://a.com/"), cites(2, 2 + two.length, "https://b.com/"), done]);
    expect(text).toBe("A ([a.com](https://a.com/), [b.com](https://b.com/))");
  });

  it("after an emoji is found whichever way the API counts it", async () => {
    for (const start of ["🎄 A ".length, [..."🎄 A "].length]) {
      const { text } = await run([delta(`🎄 A ${MARK}`), cites(start, start + MARK.length, "https://a.com/"), done]);
      expect(text).toBe("🎄 A ([a.com](https://a.com/))");
    }
  });

  it("no event explains, or that a dropped stream cut short, is removed with its space", async () => {
    expect((await run([delta(`A ${MARK}`), delta("."), done])).text).toBe("A.");
    expect((await run([delta(`A ${MARK}`), cites(2, 2 + MARK.length, "javascript:alert(1)"), done])).text).toBe("A");
    expect((await run([delta("A \ue200cite\ue202turn70")], true)).text).toBe("A");
  });

  it("in a reply that arrives whole is settled from its own annotations", async () => {
    const { text } = await run([{ type: "response.completed", response: { status: "completed", output: [{ type: "message", id: "msg_1", content: [{
      type: "output_text", text: `A ${MARK}`, annotations: [{ type: "url_citation", start_index: 2, end_index: 2 + MARK.length, url: "https://a.com/" }],
    }] }] } }]);
    expect(text).toBe("A ([a.com](https://a.com/))");
  });
});

describe("text without a marker", () => {
  it("is passed on whole, links the API already made and lone private-use characters included", async () => {
    const link = "([nodejs.org](https://nodejs.org/en/download))";
    const { text } = await run([delta("Node 26. "), delta(link), cites(9, 9 + link.length, "https://nodejs.org/en/download"), delta(" icon \ue200 and \ue201 "), done]);
    expect(text).toBe(`Node 26. ${link} icon \ue200 and \ue201 `);
  });
});

describe("a source marker in a tool call's arguments", () => {
  const args = `{"text":"The heading is “Example Domain.” ${MARK}"}`;
  const at = args.indexOf(MARK);
  const call = { type: "response.output_item.added", item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "save_note" } };

  it("becomes a link and the arguments stay valid JSON", async () => {
    const { calls } = await run([call, { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: args },
      cites(at, at + MARK.length, "https://example.com/?q=\"a\"", "fc_1"), { type: "response.function_call_arguments.done", item_id: "fc_1", arguments: args }]);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0].arguments)).toEqual({ text: "The heading is “Example Domain.” ([example.com](https://example.com/?q=\"a\"))" });
  });

  it("is settled on a stream that drops before the call is finished too", async () => {
    const { calls } = await run([call, { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: args }], true);
    expect(JSON.parse(calls[0].arguments)).toEqual({ text: "The heading is “Example Domain.”" });
  });
});

// AGENTS.md: a model-path fix lands for every provider. Every way LAX reaches a
// model is named here with where its citations are, so a new lane fails this
// until someone has looked.
describe("every search lane", () => {
  const CITATIONS: Record<SearchLane, "this parser" | string> = {
    codex: "this parser",
    xai: "this parser",
    "claude-api": "citations_delta blocks beside the text; the text holds no marker",
    "claude-cli": "the CLI prints its sources as markdown links",
    gemini: "groundingMetadata beside the text; the text holds no marker",
    "openai-compatible": "no provider search on Chat Completions",
    ollama: "no provider search",
  };
  it("is accounted for", () => {
    expect(Object.keys(CITATIONS).sort()).toEqual(Object.keys(SEARCH_BY_LANE).sort());
  });
});
