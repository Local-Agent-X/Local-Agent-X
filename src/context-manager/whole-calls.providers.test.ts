// No tool result is lost to a cut, on any provider.
//
// The automatic cut kept the last 8 rows whatever they were, so it could keep
// results whose call it had summarized away; the turn loop then left those out,
// and they were in neither the summary nor the request. The view of the past is
// made once, before a provider is chosen (turn-history.ts), and sized to the
// model's window, so every provider is listed with one: a new one fails here
// until it is added (AGENTS.md: a model-path change lands for every provider).
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";

const summarized = vi.hoisted(() => ({ rows: [] as unknown[][] }));
vi.mock("./compaction.js", () => ({ summarizeOldMessages: async (rows: unknown[]) => { summarized.rows.push(rows); return "the gist"; } }));

import { PROVIDER_IDS, type ProviderId } from "../providers/provider-ids.js";
import { applyCheckpoint, checkpointedHistory, rowsSinceCheckpoint } from "./checkpoint-history.js";
import { CHECKPOINT_KEEP_RECENT, conversationBudgetShare } from "./compaction-policy.js";
import { effectiveContextWindow } from "./effective-window.js";
import { totalTokens } from "./token-estimation.js";
import { CHAT_ROW_PAIRING, lastWholeRows, wholeCallCut } from "./whole-calls.js";

type Row = ChatCompletionMessageParam;

const WINDOWS: Record<ProviderId, number> = {
  anthropic: effectiveContextWindow("claude-opus-5-5", "cli"),
  "anthropic-api": effectiveContextWindow("claude-opus-5-5", "api"),
  codex: effectiveContextWindow("gpt-6.2-sol"),
  openai: effectiveContextWindow("gpt-6.2-sol"),
  xai: effectiveContextWindow("grok-4.7"),
  gemini: effectiveContextWindow("gemini-4-carbon"),
  "ollama-cloud": effectiveContextWindow("gpt-oss-120b"),
  local: 32_768,
  custom: effectiveContextWindow("custom-model"),
};

const user = (content: string): Row => ({ role: "user", content });
const says = (content: string): Row => ({ role: "assistant", content });
const calls = (...ids: string[]): Row => ({ role: "assistant", content: "", tool_calls: ids.map((id) => ({ id, type: "function", function: { name: "read", arguments: "{}" } })) });
const result = (id: string, content = `result ${id}`): Row => ({ role: "tool", tool_call_id: id, content });
const ids = (n: number, tag = "c") => Array.from({ length: n }, (_, i) => `${tag}${i}`);
/** About `share` of the conversation's budget in one row. */
const fill = (window: number, share: number) => "x".repeat(Math.floor(window * conversationBudgetShare(window) * share * 3.5));
const older = (window: number): Row[] => ids(20, "older").map((t, i) => i % 2 ? says(t + fill(window, 0.06)) : user(t + fill(window, 0.06)));

beforeEach(() => { summarized.rows = []; });

/** Every result is in what was summarized, or in the request with its call before it. */
function expectNoneLost(chat: Row[], view: Row[]) {
  const told = new Set(summarized.rows.flat());
  for (const row of chat) {
    if (row.role !== "tool" || told.has(row)) continue;
    const at = view.findIndex((r) => r.role === "tool" && r.tool_call_id === row.tool_call_id);
    const call = view.findIndex((r) => CHAT_ROW_PAIRING.calls(r).includes(row.tool_call_id));
    expect(at, `${row.tool_call_id} is in neither`).toBeGreaterThan(-1);
    expect(call, `${row.tool_call_id} is sent without its call`).toBeGreaterThan(-1);
    expect(call).toBeLessThan(at);
  }
}

it("lists every provider", () => {
  expect(Object.keys(WINDOWS).sort()).toEqual([...PROVIDER_IDS].sort());
});

describe.each(PROVIDER_IDS.map((id) => [id, WINDOWS[id]] as const))("on %s", (_id, window) => {
  it("the automatic cut keeps a call beside its results", async () => {
    const start = older(window);
    // More results than the kept stretch has room for, so it ends among them.
    const chat = [...start, user("read them"), calls(...ids(12)), ...ids(12).map((id) => result(id, fill(window, 0.05)))];
    const out = await checkpointedHistory(chat, {}, window);
    expect(out.newCheckpoint?.coversThrough).toBe(start.length + 1); // at the call
    expectNoneLost(chat, out.messages);
  });

  it("results too large to keep are all summarized, with their call", async () => {
    const chat = [...older(window), user("read them"), calls(...ids(12)), ...ids(12).map((id) => result(id, fill(window, 0.2))), says("done")];
    const out = await checkpointedHistory(chat, {}, window);
    expect(out.newCheckpoint?.coversThrough).toBe(chat.length - 1);
    expect(out.messages).toHaveLength(2);
    expectNoneLost(chat, out.messages);
  });

  it("and so when one step's results are all there is to keep", async () => {
    const chat = [user("read them"), calls(...ids(12)), ...ids(12).map((id) => result(id, fill(window, 0.2)))];
    const out = await checkpointedHistory(chat, {}, window);
    expect(out.newCheckpoint?.coversThrough).toBe(chat.length);
    expectNoneLost(chat, out.messages);
  });

  it("a cut that splits nothing keeps the least count when the rows are large", async () => {
    const chat = [...older(window), ...ids(10).flatMap((id) => [calls(id), result(id, fill(window, 0.1))])];
    const out = await checkpointedHistory(chat, {}, window);
    expect(out.newCheckpoint?.coversThrough).toBe(chat.length - CHECKPOINT_KEEP_RECENT);
  });

  it("and as many more as fit when they are small, short of half the budget", async () => {
    const start = older(window);
    const chat = [...start, ...ids(30).flatMap((id) => [calls(id), result(id)])];
    const out = await checkpointedHistory(chat, {}, window);
    expect(out.newCheckpoint!.coversThrough).toBeLessThanOrEqual(start.length);
    expect(out.newCheckpoint!.coversThrough).toBeGreaterThan(0);
    expect(totalTokens(out.messages)).toBeLessThan(window * conversationBudgetShare(window) * 0.6);
    expectNoneLost(chat, out.messages);
  });

  it("a stored cut inside a call's results sends the call again, with no new summary", async () => {
    const start = older(8_000);
    const chat = [...start, user("read them"), calls(...ids(12)), ...ids(12).map((id) => result(id)), says("done"), user("and now?")];
    const compactionCheckpoint = { summary: "the old gist", coversThrough: start.length + 6 };
    const out = await checkpointedHistory(chat, { compactionCheckpoint }, window);
    expect(summarized.rows).toEqual([]);
    expect(out.newCheckpoint).toBeUndefined();
    expect(out.messages.slice(1)).toEqual(chat.slice(start.length + 1));
    expect(rowsSinceCheckpoint(chat, compactionCheckpoint).slice(1)).toEqual(chat.slice(start.length + 1));
  });

  it("and is cut anew, past them, when whole they no longer fit", async () => {
    const chat = [...older(8_000), user("read them"), calls(...ids(12)), ...ids(12).map((id) => result(id, fill(window, 0.2)))];
    const compactionCheckpoint = { summary: "the old gist", coversThrough: chat.length - CHECKPOINT_KEEP_RECENT };
    const out = await checkpointedHistory(chat, { compactionCheckpoint }, window);
    expect(out.newCheckpoint?.coversThrough).toBe(chat.length);
    expect(summarized.rows).toHaveLength(1);
    expectNoneLost(chat, out.messages);
  });
});

it("any chat, cut anywhere: no result is lost", async () => {
  let seed = 7;
  const random = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  for (let round = 0; round < 300; round++) {
    const chat: Row[] = [];
    for (let step = 0; step < 4 + random(12); step++) {
      const made = ids(random(12), `r${round}s${step}c`);
      chat.push(user(`go ${step}`), ...(made.length ? [calls(...made)] : []));
      // Another call's results, or the user's words, can come between two of them.
      for (const id of made) chat.push(...(random(5) === 0 ? [user("faster")] : []), result(id, "y".repeat(random(3) === 0 ? 4_000 : 40)));
      chat.push(says("ok"));
    }
    summarized.rows = [];
    const stored = random(2) ? { summary: "old", coversThrough: random(chat.length) } : undefined;
    const known = stored && new Set(chat.slice(0, wholeCallCut(chat, stored.coversThrough, CHAT_ROW_PAIRING, "to-call")));
    const out = await checkpointedHistory(chat, { compactionCheckpoint: stored }, 4_000 + random(20_000));
    expectNoneLost(chat.filter((row) => !known?.has(row)), out.messages);
    expectNoneLost([], applyCheckpoint(chat, stored));
  }
});

describe("the cut itself", () => {
  const overlap = [user("a"), calls("1", "2"), result("1"), calls("3"), result("2"), result("3"), user("b")];

  it("moves until it splits nothing, either way", () => {
    expect(wholeCallCut(overlap, 5, CHAT_ROW_PAIRING, "to-call")).toBe(1);
    expect(wholeCallCut(overlap, 2, CHAT_ROW_PAIRING, "past-results")).toBe(6);
    for (const at of [0, 1, 6, 7]) for (const move of ["to-call", "past-results"] as const) expect(wholeCallCut(overlap, at, CHAT_ROW_PAIRING, move)).toBe(at);
  });

  it("takes a result for the nearest call under its id", () => {
    const again = [calls("1"), result("1"), user("again"), calls("1"), result("1")];
    expect(wholeCallCut(again, 2, CHAT_ROW_PAIRING, "to-call")).toBe(2);
    expect(wholeCallCut(again, 4, CHAT_ROW_PAIRING, "to-call")).toBe(3);
  });

  it("a caller's cap on messages takes in the call its first results answer", () => {
    const chat = [user("a"), says("b"), calls("1", "2"), result("1"), result("2"), says("c")];
    expect(lastWholeRows(chat, 2)).toEqual(chat.slice(2));
    expect(lastWholeRows(chat, 1)).toEqual(chat.slice(5));
    expect(lastWholeRows(chat, 50)).toEqual(chat);
  });
});
