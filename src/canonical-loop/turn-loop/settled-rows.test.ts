// A provider with explicit cache breakpoints reads back only what an earlier
// request marked. These drive the real seams from a chat's stored history to
// the turn input (applyCheckpoint → seedOpMessages → buildTurnInput) for two
// consecutive messages, and hold the one property the marks rest on: the row
// a message reads at is the row the message before wrote at, and everything
// up to it is the same in both.
import { describe, it, expect } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { Op } from "../../ops/types.js";
import type { PreparedAgentRequest } from "../../agent-request/types.js";
import type { TurnInput } from "../adapter-contract.js";
import type { CanonicalMessage } from "../contract-types.js";
import { applyCheckpoint } from "../../context-manager/checkpoint-history.js";
import { sanitizeHistory } from "../../providers/sanitize.js";
import { markHarnessRow } from "../../harness-rows.js";
import { isElidedToolResult } from "../../harness-text.js";
import { withCompletionsCarried } from "../../agent-request/completion-carry.js";
import { seedOpMessages } from "../chat-runner/seed-messages.js";
import { buildTurnInput } from "./build-input.js";
import { settledRows, settledTurnEnds } from "./settled-rows.js";

const WINDOW = 200_000;
// Three of these put a conversation past the line where finished turns' tool
// output is stubbed (compaction-policy.ts FINISHED_TURN_PRUNE_AT_TOKENS).
const fileDump = (n: number) => `file ${n}\n${"0123456789 ".repeat(6_000)}`;

/** One finished turn as the chat stores it: the message, what was recalled
 *  for it, a tool round and the reply. */
function storedTurn(n: number): ChatCompletionMessageParam[] {
  return [
    { role: "user", content: `message ${n}` },
    markHarnessRow({ role: "user", content: `recalled for message ${n}` }, "recall"),
    { role: "assistant", content: `reading file ${n}`, tool_calls: [{ id: `call-${n}`, type: "function", function: { name: "read", arguments: `{"n":${n}}` } }] },
    { role: "tool", tool_call_id: `call-${n}`, content: fileDump(n) },
    { role: "assistant", content: `answer ${n}` },
  ];
}

const stored = (turns: number) => Array.from({ length: turns }, (_, i) => storedTurn(i + 1)).flat();

let seq = 0;
/** The first request of the message that follows `history`, as the loop builds it. */
async function firstRequest(history: ChatCompletionMessageParam[], message: string): Promise<TurnInput> {
  const opId = `op_settled_rows_${seq++}`;
  const view = applyCheckpoint(sanitizeHistory(history), undefined, WINDOW);
  seedOpMessages(opId, { cleanHistory: view, images: [] } as unknown as PreparedAgentRequest, message, `recalled for ${message}`);
  return buildTurnInput({ id: opId, type: "chat_turn", task: message, lane: "interactive" } as unknown as Op, 0, null);
}

const sent = (m: CanonicalMessage) => ({ role: m.role, content: m.content });
const at = (input: TurnInput, id: string) => input.messages.findIndex((m) => m.messageId === id);
const text = (m: CanonicalMessage) => (m.content as { text?: string }).text ?? "";

describe("settled rows across two messages of one chat", () => {
  it("names the rows before the last two finished turns on a message's first request", async () => {
    const input = await firstRequest(stored(3), "message 4");
    const named = (input.cacheFrontierMessageIds ?? []).map((id) => text(input.messages[at(input, id)]));
    expect(named).toEqual(["answer 1", "answer 2"]);
  });

  it("reads where the message before wrote, with every row up to there unchanged", async () => {
    const before = await firstRequest(stored(3), "message 4");
    const after = await firstRequest([...stored(3), ...storedTurn(4)], "message 5");
    const wrote = at(before, before.cacheFrontierMessageIds![1]);
    const reads = at(after, after.cacheFrontierMessageIds![0]);
    expect(reads).toBe(wrote);
    expect(after.messages.slice(0, reads + 1).map(sent)).toEqual(before.messages.slice(0, wrote + 1).map(sent));
  });

  // What makes the end of the conversation useless to the next message, and
  // the settled row needed: the turn that was newest is reshaped.
  it("has rows after the settled one that the next message sends differently", async () => {
    const before = await firstRequest(stored(3), "message 4");
    const after = await firstRequest([...stored(3), ...storedTurn(4)], "message 5");
    const dump = (input: TurnInput) => input.messages.find((m) => m.role === "tool_result" && JSON.stringify(m.content).includes("call-3"))!;
    expect(isElidedToolResult(text(dump(before)))).toBe(false);
    expect(isElidedToolResult(text(dump(after)))).toBe(true);
  });

  it("is not moved by what a turn's save adds beside its message", async () => {
    const plain = await firstRequest([...stored(3), ...storedTurn(4)], "message 5");
    const finished = [{ opId: "op_w", task: "send the email", status: "completed", summary: "sent" }] as unknown as Parameters<typeof withCompletionsCarried>[1];
    const carried = await firstRequest([...stored(3), ...withCompletionsCarried(storedTurn(4), finished)], "message 5");
    const names = (input: TurnInput) => input.cacheFrontierMessageIds!.map((id) => text(input.messages[at(input, id)]));
    expect(names(carried)).toEqual(names(plain));
    expect(names(carried)).toEqual(["answer 2", "answer 3"]);
  });

  it("names nothing for a first message, and one row for a second", async () => {
    expect((await firstRequest([], "message 1")).cacheFrontierMessageIds).toBeUndefined();
    const second = await firstRequest(stored(1), "message 2");
    expect(second.cacheFrontierMessageIds).toBeUndefined(); // the one finished turn opens the view: no row before it
    const third = await firstRequest(stored(2), "message 3");
    expect(third.cacheFrontierMessageIds!.map((id) => text(third.messages[at(third, id)]))).toEqual(["answer 1"]);
  });
});

describe("settledRows", () => {
  const row = (id: string, role: CanonicalMessage["role"], content: unknown): CanonicalMessage => ({ messageId: id, role, content });
  const view = [
    row("hist-a", "user", { text: "one" }),
    row("hist-b", "assistant", { text: "answer one" }),
    row("hist-c", "user", { text: "two" }),
    row("hist-d", "assistant", { text: "answer two" }),
    row("hist-e", "user", { text: "three" }),
    row("hist-f", "assistant", { text: "answer three" }),
    row("um-g", "user", { text: "four" }),
    row("am-h", "assistant", { text: "", toolCalls: [{ id: "t", name: "read", arguments: "{}" }] }),
    row("tr-i", "tool_result", { toolCallId: "t", result: "body" }),
  ];

  it("names both turn ends on the first request and the newer one after it", () => {
    expect(settledRows(view, 0, undefined)).toEqual(["hist-b", "hist-d"]);
    expect(settledRows(view, 1, undefined)).toEqual(["hist-d"]);
  });

  it("adds the tool-round prune's boundary once a batch was taken", () => {
    expect(settledRows(view, 3, "tr-i")).toEqual(["hist-d", "tr-i"]);
    expect(settledRows(view, 3, "hist-d")).toEqual(["hist-d"]);
  });

  it("counts a turn by the message that started it, not by a row the harness put beside one", () => {
    const withHarnessRows = [
      ...view.slice(0, 5),
      row("hist-n", "user", { text: "keep going", kind: "nudge" }),
      ...view.slice(5),
    ];
    expect(settledTurnEnds(withHarnessRows)).toEqual(["hist-b", "hist-d"]);
  });

  it("names nothing for a run that was seeded with no conversation", () => {
    expect(settledTurnEnds([row("um-a", "user", { text: "do the task" }), row("am-b", "assistant", { text: "done" })])).toEqual([]);
  });
});
