// The checkpoint's summary written ahead of the fold line: taken at the line
// with nothing to wait for, and only when it still stands for the chat.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { totalTokens } from "./token-estimation.js";
import { conversationBudgetShare, prepareSummaryAtTokens } from "./compaction-policy.js";
import { isCompacting } from "../session/compaction-hold.js";

const summarize = vi.hoisted(() => vi.fn<(m: unknown[], opts: { sessionId: string | null; signal?: AbortSignal }) => Promise<string | null>>());
vi.mock("./compaction.js", () => ({ summarizeOldMessages: summarize }));

const { checkpointedHistory, prepareCheckpoint } = await import("./checkpoint-history.js");

const WINDOW = 20_000;
const FOLD = Math.floor(WINDOW * conversationBudgetShare(WINDOW));
const PREPARE = prepareSummaryAtTokens(WINDOW).betweenMessages;
const row = (i: number, chars = 1_000): ChatCompletionMessageParam =>
  ({ role: i % 2 === 0 ? "user" : "assistant", content: `message ${i} ${"x".repeat(chars)}` } as ChatCompletionMessageParam);
const chat = (n: number) => Array.from({ length: n }, (_, i) => row(i));
const sized = (line: number) => { let n = 0; while (totalTokens(chat(n)) < line) n++; return n; };
/** Past the prepare line and under the fold line; then over it. */
const NEAR = sized(PREPARE) + 1;
const OVER = sized(FOLD) + 2;

let n = 0;
let sessionId = "";
beforeEach(() => {
  sessionId = `prepared-${n++}`;
  summarize.mockReset();
  summarize.mockResolvedValue("written ahead");
});

const prepare = (messages: ChatCompletionMessageParam[], compactionCheckpoint?: { summary: string; coversThrough: number }, opts = {}) =>
  prepareCheckpoint(messages, { compactionCheckpoint }, WINDOW, { sessionId, ...opts });
const next = (messages: ChatCompletionMessageParam[], compactionCheckpoint?: { summary: string; coversThrough: number }, opts = {}) =>
  checkpointedHistory(messages, { compactionCheckpoint }, WINDOW, { sessionId, ...opts });

describe("a checkpoint's summary written ahead", () => {
  it("the fixture sits where it says", () => {
    expect(totalTokens(chat(NEAR))).toBeGreaterThanOrEqual(PREPARE);
    expect(totalTokens(chat(NEAR))).toBeLessThan(FOLD);
    expect(totalTokens(chat(OVER))).toBeGreaterThan(FOLD);
  });

  it("is used at the line with no summarizer call, the rows since verbatim, and the same bytes on every later message", async () => {
    await prepare(chat(NEAR));
    expect(summarize).toHaveBeenCalledTimes(1);
    const [summarized] = summarize.mock.calls[0];
    summarize.mockClear();

    const out = await next(chat(OVER));
    expect(summarize).not.toHaveBeenCalled();
    const cut = out.newCheckpoint!.coversThrough;
    expect(out.newCheckpoint).toEqual({ summary: "written ahead", coversThrough: cut });
    // Cut from what was there when it was written, the least count or more kept.
    expect(cut).toBeLessThanOrEqual(NEAR - 8);
    expect(summarized).toHaveLength(cut);
    expect(out.messages.slice(1)).toEqual(chat(OVER).slice(cut));

    const later = await next(chat(OVER + 2), out.newCheckpoint);
    expect(summarize).not.toHaveBeenCalled();
    expect(JSON.stringify(later.messages[0])).toBe(JSON.stringify(out.messages[0]));
  });

  it("does not move the line: under it the conversation is sent whole", async () => {
    await prepare(chat(NEAR));
    const out = await next(chat(NEAR));
    expect(out.newCheckpoint).toBeUndefined();
    expect(out.messages).toEqual(chat(NEAR));
  });

  it("is not started under the prepare line, against a guessed window, or twice for the same head", async () => {
    await prepare(chat(sized(PREPARE) - 2));
    await prepare(chat(NEAR), undefined, { windowIsGuess: true });
    expect(summarize).not.toHaveBeenCalled();
    await prepare(chat(NEAR));
    await prepare(chat(NEAR));
    await prepare(chat(NEAR + 1));
    expect(summarize).toHaveBeenCalledTimes(1);
  });

  it("the measured system prompt and tools count toward the prepare line too", async () => {
    const short = chat(sized(PREPARE) - 5);
    await prepare(short);
    expect(summarize).not.toHaveBeenCalled();
    await prepare(short, undefined, { overheadTokens: PREPARE - totalTokens(short) + 1 });
    expect(summarize).toHaveBeenCalledTimes(1);
  });

  const stale = async (messages: ChatCompletionMessageParam[], checkpoint?: { summary: string; coversThrough: number }) => {
    summarize.mockClear();
    summarize.mockResolvedValue("written now");
    const out = await next(messages, checkpoint);
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(out.newCheckpoint?.summary).toBe("written now");
    return out;
  };

  it("is ignored when a row it covers is another one now, however many rows there are", async () => {
    await prepare(chat(NEAR));
    const retold = chat(OVER);
    retold[2] = { role: "user", content: `something else ${"y".repeat(1_000)}` };
    await stale(retold);
  });

  it("is ignored when the chat's own checkpoint moved since", async () => {
    await prepare(chat(NEAR));
    await stale(chat(OVER + 14), { summary: "compacted by hand", coversThrough: 4 });
  });

  it("is ignored when the rows since do not fit beside it", async () => {
    await prepare(chat(NEAR));
    const grown = [...chat(NEAR), ...Array.from({ length: 10 }, (_, i) => row(NEAR + i, 8_000))];
    const out = await stale(grown);
    expect(out.newCheckpoint!.coversThrough).toBe(grown.length - 8);
  });

  it("another chat never gets it", async () => {
    await prepare(chat(NEAR));
    sessionId = "somebody-else";
    await stale(chat(OVER));
  });

  it("is not offered for saving against a window that is a guess by then", async () => {
    await prepare(chat(NEAR));
    const out = await next(chat(OVER), undefined, { windowIsGuess: true });
    expect(out.newCheckpoint).toBeUndefined();
    expect(String(out.messages[0].content)).toContain("written ahead");
  });

  it("still being written at the line: the turn waits for that one, shown as compacting; before the line it is not", async () => {
    let finish!: (v: string | null) => void;
    summarize.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const writing = prepare(chat(NEAR));
    await vi.waitFor(() => expect(summarize).toHaveBeenCalledTimes(1));
    expect(isCompacting(sessionId)).toBe(false);

    const turn = next(chat(OVER));
    expect(isCompacting(sessionId)).toBe(true);
    finish("just in time");
    expect((await turn).newCheckpoint?.summary).toBe("just in time");
    expect(isCompacting(sessionId)).toBe(false);
    expect(summarize).toHaveBeenCalledTimes(1);
    await writing;
  });

  it("a failed one leaves the line as it was", async () => {
    summarize.mockRejectedValueOnce(new Error("provider down"));
    await expect(prepare(chat(NEAR))).resolves.toBeUndefined();
    await stale(chat(OVER));
  });

  it("given up while it is written: the summarizer is told and the next turn does not wait on it", async () => {
    summarize.mockImplementationOnce((_m, { signal }) => new Promise((resolve) => signal!.addEventListener("abort", () => resolve(null))));
    const stop = new AbortController();
    const writing = prepare(chat(NEAR), undefined, { signal: stop.signal });
    await vi.waitFor(() => expect(summarize).toHaveBeenCalledTimes(1));
    stop.abort();
    const out = next(chat(OVER));
    await writing;
    expect((await out).newCheckpoint?.summary).toBe("written ahead");
    expect(summarize).toHaveBeenCalledTimes(2);
  });

  it("is written as the chat's own work, so a private chat's stays on this machine", async () => {
    await prepare(chat(NEAR));
    expect(summarize.mock.calls[0][1].sessionId).toBe(sessionId);
  });
});
