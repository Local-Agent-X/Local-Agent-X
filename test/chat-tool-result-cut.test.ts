// @vitest-environment happy-dom
//
// A step's card offers "Show all output" (routes/chat-tool-call.ts) when the
// chat holds only the first 500 characters of its result. The card guessed
// that from the text's length and, on a reloaded chat, had no call id to read
// the rest by, so the button was gone the moment the chat was reopened; the
// phone had nothing to read it by either (2026-12-14). Whoever cuts a result
// now says so, and a reloaded row names its call.
import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { projectSessionForUI } from "../src/memory/session-message-log.js";
import { UI_TOOL_RESULT_MAX_CHARS } from "../src/memory/session-ui-projection.js";
import type { Session } from "../src/types.js";

const here = dirname(fileURLToPath(import.meta.url));
const LONG = Array.from({ length: 80 }, (_, i) => `line ${i} of the test run`).join("\n");

type ToolRow = { type: string; name: string; toolCallId?: string; result?: string; resultCut?: boolean };

describe("a cut tool result says it was cut, and names its call", () => {
  it("the fixture is longer than what the chat keeps", () => {
    expect(LONG.length).toBeGreaterThan(UI_TOOL_RESULT_MAX_CHARS);
  });

  it("reload: the projection's rows carry the call id, and only a cut result is marked", () => {
    const session = {
      id: "s1", title: "t", createdAt: 0, updatedAt: 0,
      messages: [
        { role: "user", content: "run the tests" },
        { role: "assistant", content: "", tool_calls: [{ id: "c-long", function: { name: "bash", arguments: "{}" } }, { id: "c-short", function: { name: "bash", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c-long", content: LONG },
        { role: "tool", tool_call_id: "c-short", content: "ok" },
      ],
    } as unknown as Session;
    const tools = (projectSessionForUI(session).messages[1] as { _tools: ToolRow[] })._tools;
    expect(tools.map((t) => [t.type, t.toolCallId])).toEqual([["start", "c-long"], ["end", "c-long"], ["start", "c-short"], ["end", "c-short"]]);
    const [, longEnd, , shortEnd] = tools;
    expect(longEnd!.resultCut).toBe(true);
    expect(longEnd!.result!.length).toBeLessThanOrEqual(UI_TOOL_RESULT_MAX_CHARS);
    expect(shortEnd!.resultCut).toBeUndefined();
    expect(shortEnd!.result).toBe("ok");
  });

  describe("live: the stream reducer", () => {
    type Store = {
      startTurn(id: string, anchor?: number): unknown;
      applyEvent(id: string, ev: Record<string, unknown>): void;
      get(id: string): { toolEvents: ToolRow[] } | undefined;
    };
    let store: Store;
    beforeAll(() => {
      for (const file of ["agentxos-timeline.js", "chat-stream-blocks.js", "chat-stream-reducer.js", "chat-stream-admit.js", "chat-stream-store.js"]) {
        // eslint-disable-next-line no-new-func
        new Function(readFileSync(join(here, "../public/js", file), "utf8"))();
      }
      store = (globalThis as unknown as { window: { ChatStreamStore: Store } }).window.ChatStreamStore;
    });

    it("marks the end of a result it cut, and not one it kept whole", () => {
      store.startTurn("cut", 0);
      for (const [id, result] of [["c-long", LONG], ["c-short", "ok"]] as const) {
        store.applyEvent("cut", { type: "tool_start", toolName: "bash", toolCallId: id, args: {} });
        store.applyEvent("cut", { type: "tool_end", toolName: "bash", toolCallId: id, result, allowed: true, status: "ok" });
      }
      const ends = store.get("cut")!.toolEvents.filter((t) => t.type === "end");
      expect(ends.map((t) => [t.toolCallId, t.resultCut === true])).toEqual([["c-long", true], ["c-short", false]]);
    });
  });
});
