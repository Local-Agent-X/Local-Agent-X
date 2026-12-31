import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { CHECKPOINT_KEEP_RECENT, conversationBudgetShare, keptTailTokens } from "./compaction-policy.js";
import { summaryReplyChars } from "./summary-budget.js";
import { totalTokens } from "./token-estimation.js";

const summarize = vi.hoisted(() => vi.fn<(m: unknown[]) => Promise<string | null>>());
vi.mock("./compaction.js", () => ({ summarizeOldMessages: summarize }));

const { applyCheckpoint, checkpointedHistory } = await import("./checkpoint-history.js");

const msg = (i: number): ChatCompletionMessageParam =>
  ({ role: i % 2 === 0 ? "user" : "assistant", content: `message ${i} ${"x".repeat(400)}` } as ChatCompletionMessageParam);

/** The recent rows kept: all that fit the kept stretch's tokens, and no more. */
const expectKeptStretch = (out: ChatCompletionMessageParam[], whole: ChatCompletionMessageParam[], budget: number) => {
  const kept = out.length - 1;
  expect(out.slice(1)).toEqual(whole.slice(-kept));
  expect(kept).toBeGreaterThan(CHECKPOINT_KEEP_RECENT);
  expect(totalTokens(whole.slice(-kept))).toBeLessThanOrEqual(budget);
  expect(totalTokens(whole.slice(-kept - 1))).toBeGreaterThan(budget);
};

const conversation = (n: number) => Array.from({ length: n }, (_, i) => msg(i));

beforeEach(() => {
  summarize.mockReset();
  summarize.mockResolvedValue("earlier: they set up the CRM and fixed the invoice bug");
});

describe("applying an existing checkpoint", () => {
  it("replaces the covered messages with one summary row and keeps the tail verbatim", () => {
    const out = applyCheckpoint(conversation(10), { summary: "the gist", coversThrough: 6 });
    expect(out).toHaveLength(5); // summary + 4 tail
    expect(out[0].role).toBe("system");
    expect(String(out[0].content)).toContain("the gist");
    expect(String(out[1].content)).toContain("message 6");
  });

  it("ignores a checkpoint that reaches past the end", () => {
    const messages = conversation(4);
    expect(applyCheckpoint(messages, { summary: "x", coversThrough: 99 })).toBe(messages);
  });

  it("no checkpoint → the conversation, untouched", () => {
    const messages = conversation(4);
    expect(applyCheckpoint(messages, undefined)).toBe(messages);
  });
});

describe("deciding when to checkpoint", () => {
  it("leaves a short conversation alone and calls no summarizer", async () => {
    const out = await checkpointedHistory(conversation(6), {}, 200_000);
    expect(out.newCheckpoint).toBeUndefined();
    expect(out.messages).toHaveLength(6);
    expect(summarize).not.toHaveBeenCalled();
  });

  it("checkpoints once the conversation outgrows its share of the window", async () => {
    const out = await checkpointedHistory(conversation(60), {}, 8_000);
    expect(out.newCheckpoint, "a conversation over budget should have been checkpointed").toBeDefined();
    expect(out.newCheckpoint!.coversThrough).toBe(60 - (out.messages.length - 1));
    expect(out.messages[0].role).toBe("system");
    expectKeptStretch(out.messages, conversation(60), keptTailTokens(8_000, totalTokens(conversation(60))));
  });

  // A cut against a guessed window (an unmeasured local model's floor) is
  // saved and reused on every later turn, so it would outlive the guess.
  it("bounds this request on a guessed window but offers nothing to save", async () => {
    const out = await checkpointedHistory(conversation(60), {}, 8_000, { windowIsGuess: true });
    expect(out.newCheckpoint).toBeUndefined();
    expect(out.messages[0].role).toBe("system");
    expectKeptStretch(out.messages, conversation(60), keptTailTokens(8_000, totalTokens(conversation(60))));
  });

  // The whole point: the old part must be the SAME bytes next message, or the
  // provider's cache prefix breaks on a conversation that didn't change.
  it("reuses an existing checkpoint verbatim instead of re-summarizing", async () => {
    const existing = { summary: "the gist so far", coversThrough: 52 };
    const first = await checkpointedHistory(conversation(60), { compactionCheckpoint: existing }, 8_000);
    const second = await checkpointedHistory(conversation(62), { compactionCheckpoint: existing }, 8_000);
    expect(summarize).not.toHaveBeenCalled();
    expect(first.newCheckpoint).toBeUndefined();
    expect(second.newCheckpoint).toBeUndefined();
    // Byte-identical head, two messages apart.
    expect(second.messages[0]).toEqual(first.messages[0]);
    expect(String(second.messages[1].content)).toBe(String(first.messages[1].content));
  });

  // A summary for a large window may be 24,000 characters, and one that long is
  // still the chat's own: taken for an outgrown one, it was rewritten, and the
  // prefix with it, on every message past the line.
  it("reuses the longest summary its window allows, byte for byte, until the tail has grown", async () => {
    const window = 200_000;
    const existing = { summary: "s".repeat(summaryReplyChars(window)), coversThrough: 40 };
    // The tail alone is over budget, all of it in rows a new cut would keep.
    const chat = [...conversation(41), ...Array.from({ length: 9 }, (_, i) =>
      ({ role: i % 2 ? "user" : "assistant", content: `recent ${i} ${"y".repeat(70_000)}` } as ChatCompletionMessageParam))];
    const first = await checkpointedHistory(chat, { compactionCheckpoint: existing }, window);
    const second = await checkpointedHistory([...chat, msg(50)], { compactionCheckpoint: existing }, window);
    expect(totalTokens(first.messages)).toBeGreaterThan(window * conversationBudgetShare(window));
    expect(summarize).not.toHaveBeenCalled();
    expect(JSON.stringify(second.messages.slice(0, first.messages.length))).toBe(JSON.stringify(first.messages));
  });

  it("tells the summarizer the chat's window", async () => {
    await checkpointedHistory(conversation(60), {}, 8_000);
    expect(summarize).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ windowTokens: 8_000 }));
  });

  it("re-cuts only once the tail has grown enough to be worth it", async () => {
    // Both cases are OVER budget — the only difference is how much the tail
    // has grown since the last cut.
    const existing = { summary: "the gist so far", coversThrough: 40 };
    const notYet = await checkpointedHistory(conversation(50), { compactionCheckpoint: existing }, 2_000);
    expect(notYet.newCheckpoint, "10 new messages is under the re-cut threshold").toBeUndefined();

    const now = await checkpointedHistory(conversation(80), { compactionCheckpoint: existing }, 2_000);
    expect(now.newCheckpoint).toBeDefined();
    expect(now.newCheckpoint!.coversThrough).toBeGreaterThan(existing.coversThrough);
  });

  it("a failed summarize sends the conversation rather than dropping it", async () => {
    summarize.mockResolvedValue(null);
    const out = await checkpointedHistory(conversation(60), {}, 8_000);
    expect(out.newCheckpoint).toBeUndefined();
    expect(out.messages).toHaveLength(60);
  });
});

// The system prompt and tool schemas travel with every request, so a chat that
// fits the fold line by itself can still be too big for the request.
describe("the measured system prompt and tools take room from the conversation", () => {
  const WINDOW = 100_000;
  const MESSAGES = 40;
  const foldLine = Math.floor(WINDOW * conversationBudgetShare(WINDOW));
  // About half the fold line, so every case is thousands of tokens clear of it.
  const chars = Math.floor((foldLine / 2 / MESSAGES) * 3.5);
  const chat = Array.from({ length: MESSAGES }, (_, i) =>
    ({ role: i % 2 === 0 ? "user" : "assistant", content: `message ${i} ${"x".repeat(chars)}` } as ChatCompletionMessageParam));
  /** What the fold line leaves for the overhead beside this chat. */
  const room = foldLine - totalTokens(chat);
  const margin = Math.floor(foldLine / 10);

  const expectWhole = (out: Awaited<ReturnType<typeof checkpointedHistory>>) => {
    expect(out.messages).toEqual(chat);
    expect(out.newCheckpoint).toBeUndefined();
    expect(summarize).not.toHaveBeenCalled();
  };
  const expectFolded = (out: Awaited<ReturnType<typeof checkpointedHistory>>, overheadTokens: number) => {
    expect(out.newCheckpoint?.coversThrough).toBe(MESSAGES - (out.messages.length - 1));
    expect(out.messages[0].role).toBe("system");
    expect(String(out.messages[0].content)).toContain("fixed the invoice bug");
    // Never more than half of what the overhead leaves the conversation.
    expectKeptStretch(out.messages, chat, Math.min(keptTailTokens(WINDOW, totalTokens(chat)), (foldLine - overheadTokens) / 2));
  };

  it("folds a chat that fits alone but not beside its overhead", async () => {
    expectWhole(await checkpointedHistory(chat, {}, WINDOW));
    expectFolded(await checkpointedHistory(chat, {}, WINDOW, { overheadTokens: room + 2 * margin }), room + 2 * margin);
  });

  it("leaves the chat whole when a small overhead still fits beside it", async () => {
    expectWhole(await checkpointedHistory(chat, {}, WINDOW, { overheadTokens: Math.floor(room / 4) }));
  });

  it("folds as the overhead passes the room the chat leaves, not before", async () => {
    expectWhole(await checkpointedHistory(chat, {}, WINDOW, { overheadTokens: room - margin }));
    expectFolded(await checkpointedHistory(chat, {}, WINDOW, { overheadTokens: room + margin }), room + margin);
  });
});

describe("tool output from finished turns", () => {
  // read a file, answer, then two more messages: the read is two turns back.
  const FILE = "y".repeat(20_000); // ~5.7k tokens
  const withRead = (): ChatCompletionMessageParam[] => [
    { role: "user", content: "what does parser.ts do?" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: FILE },
    { role: "assistant", content: "It parses." },
    { role: "user", content: "and the tests?" },
    { role: "assistant", content: "They cover it." },
    { role: "user", content: "now change it" },
  ] as ChatCompletionMessageParam[];

  it("stays whole while the conversation is a small part of the window, so nothing is read twice", async () => {
    const out = await checkpointedHistory(withRead(), {}, 949_000);
    expect(out.messages[2].content).toBe(FILE);
  });

  it("is stubbed once the conversation is past the prune line", async () => {
    const out = await checkpointedHistory(withRead(), {}, 10_000); // ~6k of 10k: past 45%, under the 75% checkpoint
    expect(out.newCheckpoint).toBeUndefined();
    expect(String(out.messages[2].content)).toMatch(/^\[earlier tool result elided — read/);
  });

  it("a caller with no window keeps the old rule: stubbed at any size", () => {
    expect(String(applyCheckpoint(withRead(), undefined)[2].content)).toMatch(/^\[earlier tool result elided/);
  });
});
