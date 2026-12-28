/**
 * One step's results larger than the whole window (2026-12-27): twelve emails
 * read at once on a local model. No history is left to drop, so the results
 * themselves are cut, and the retry goes out inside the window by the token
 * count the runtime refused with, not by the characters guess.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../context-manager/status.js", () => ({ getContextStatus: vi.fn() }));
vi.mock("../../context-manager/compaction.js", () => ({ summarizeOldMessages: vi.fn(async () => "The user asked for their email to be checked.") }));

import { getContextStatus } from "../../context-manager/status.js";
import { compactHistory, forceCompactNext, toChatParams } from "./compact-history.js";
import { clearSummaryCache } from "./compact-summary-cache.js";
import { _resetResultCuts } from "./fit-tool-results.js";
import { refusedPromptTokens } from "./refused-prompt-size.js";
import { extractToolResultText } from "./content-extract.js";
import { totalTokens } from "../../context-manager/token-estimation.js";
import type { CanonicalMessage } from "../contract-types.js";

const WINDOW = 100_000;
const QUESTION = "check my email";
const step = (chars: number[]): CanonicalMessage[] => [
  { messageId: "u", role: "user", content: { text: QUESTION }, turnIdx: 0, seqInTurn: 0 },
  { messageId: "a", role: "assistant", content: { text: "", toolCalls: chars.map((_, i) => ({ id: `c${i}`, name: "email_read_message", arguments: "{}" })) }, turnIdx: 0, seqInTurn: 1 },
  ...chars.map((n, i): CanonicalMessage => ({ messageId: `r${i}`, role: "tool_result", content: { toolCallId: `c${i}`, result: "x".repeat(n), status: "ok" }, turnIdx: 0, seqInTurn: 2 + i })),
];
const estimate = (rows: CanonicalMessage[]) => totalTokens(toChatParams(rows));
const lengths = (rows: CanonicalMessage[]) => rows.filter((m) => m.role === "tool_result").map((m) => extractToolResultText(m.content).length);

beforeEach(() => {
  _resetResultCuts();
  clearSummaryCache();
  vi.mocked(getContextStatus).mockReset().mockImplementation((params) => {
    const usedTokens = totalTokens(params as Parameters<typeof totalTokens>[0]);
    return { usedTokens, maxTokens: WINDOW, percentage: Math.round((usedTokens / WINDOW) * 100), level: "ok", shouldCompact: usedTokens > WINDOW, forceCompact: usedTokens > WINDOW };
  });
});

describe("a step whose results alone outgrow the window", () => {
  it("is cut to the size the refusal reported, and stays cut on the next step", async () => {
    const rows = step([...Array(11).fill(25_000), 400]);
    const first = await compactHistory(rows, "m", null, "op-batch");
    expect(first.compacted, "the guess says it fits").toBe(false);

    const real = estimate(rows) * 1.6;
    forceCompactNext("op-batch", { promptTokens: real });
    const retry = await compactHistory(rows, "m", null, "op-batch");
    expect(retry.compacted).toBe(true);
    expect(estimate(retry.messages) * 1.6, "fits by the runtime's own count").toBeLessThan(WINDOW * 0.75);
    expect(JSON.stringify(retry.messages)).toContain(QUESTION);
    expect(retry.messages.filter((m) => m.role === "tool_result")).toHaveLength(12);
    expect(lengths(retry.messages)[11], "a small result is left whole").toBe(400);
    expect(extractToolResultText(retry.messages[2].content)).toContain("run this call again on its own");

    const later = await compactHistory(rows, "m", null, "op-batch");
    expect(later.messages).toEqual(retry.messages);
    expect(later.viewShape, "the next step can be sized by this one's real count").toBe(retry.viewShape);
    expect(later.viewShape).toBeTruthy();
  });

  it("is cut when the refusal names no size", async () => {
    const rows = step(Array(12).fill(25_000));
    await compactHistory(rows, "m", null, "op-unsaid");
    forceCompactNext("op-unsaid", {});
    const once = await compactHistory(rows, "m", null, "op-unsaid");
    expect(estimate(once.messages)).toBeLessThan(estimate(rows) * 0.6);
    // Refused again (it was denser still): the next one is smaller again.
    forceCompactNext("op-unsaid", {});
    const twice = await compactHistory(rows, "m", null, "op-unsaid");
    expect(estimate(twice.messages)).toBeLessThan(estimate(once.messages) * 0.6);
    expect(extractToolResultText(twice.messages[2].content)).toContain("of 25000 characters are shown");
    expect((await compactHistory(rows, "m", null, "op-unsaid")).messages).toEqual(twice.messages);
  });

  it("is cut before sending when the estimate already says it cannot fit", async () => {
    const retry = await compactHistory(step(Array(12).fill(50_000)), "m", null, "op-ahead");
    expect(estimate(retry.messages)).toBeLessThanOrEqual(WINDOW * 0.75);
  });

  it("is left alone when the summary was asked for other reasons", async () => {
    const rows = step(Array(4).fill(25_000));
    forceCompactNext("op-pivot");
    expect(lengths((await compactHistory(rows, "m", null, "op-pivot")).messages)).toEqual(Array(4).fill(25_000));
  });
});

describe("the size a refusal names", () => {
  it.each([
    ["Ollama", "400 request (165000 tokens) exceeds the available context size (131072 tokens), try increasing it", 165_000],
    ["Ollama, by input length", "the input length (9000 tokens) exceeds the context length (8192)", 9_000],
    ["Ollama, on another engine", "The prompt is too long: 9000, model maximum context length: 8192", 9_000],
    ["LM Studio", 'Engine protocol predict request returned 400: {"error":{"code":400,"message":"request (35892 tokens) exceeds the available context size (8192 tokens), try increasing it","type":"exceed_context_size_error"}}', 35_892],
    ["Anthropic", "prompt is too long: 210000 tokens > 200000 maximum", 210_000],
    ["OpenAI", "This model's maximum context length is 128000 tokens. However, your messages resulted in 130,512 tokens.", 130_512],
    ["vLLM", "maximum context length is 8192 tokens. However, you requested 9000 tokens (8000 in the messages, 1000 in the completion)", 8_000],
    ["Gemini", "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).", 1_200_000],
    ["LAX's preflight", "Request needs ~65,721 tokens but m is running with a 65,536-token context window", 65_721],
    ["one that names none", "input is too long", undefined],
  ])("%s", (_who, message, tokens) => {
    expect(refusedPromptTokens(message)).toBe(tokens);
  });
});
