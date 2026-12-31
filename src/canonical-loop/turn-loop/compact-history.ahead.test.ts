// The op's next head summary written ahead of "Compact at" (compact-summary-ahead.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../context-manager/status.js", () => ({ getContextStatus: vi.fn() }));
vi.mock("../../context-manager/compaction.js", () => ({ summarizeOldMessages: vi.fn() }));
vi.mock("./changed-files-line.js", () => ({ changedFilesCarry: () => "" }));

import { compactHistory, compactionBreakerState, forceCompactNext } from "./compact-history.js";
import { prepareSummaryAtTokens } from "../../context-manager/compaction-policy.js";
import { getContextStatus } from "../../context-manager/status.js";
import { summarizeOldMessages } from "../../context-manager/compaction.js";
import type { CanonicalMessage } from "../contract-types.js";

const mockStatus = vi.mocked(getContextStatus);
const mockSummarize = vi.mocked(summarizeOldMessages);

const WINDOW = 1_000_000;
const TOKENS_PER_ROW = 10_000;
const COMPACT_AT = 400_000;
const { midTask: PREPARE_AT } = prepareSummaryAtTokens(WINDOW);

/** `n` rows of an op: one request, then assistant and user rows by turns. */
const rows = (n: number, from = "r"): CanonicalMessage[] => Array.from({ length: n }, (_, i) =>
  ({ messageId: `${from}${i}`, role: i % 2 === 0 ? "user" : "assistant", content: { text: `row ${i}` } }));
const NEAR = PREPARE_AT / TOKENS_PER_ROW; // 34 rows
const AT_LINE = COMPACT_AT / TOKENS_PER_ROW; // 40 rows

let seq = 0;
let op = "";
beforeEach(() => {
  op = `op-ahead-${seq++}`;
  mockStatus.mockReset();
  mockSummarize.mockReset();
  mockSummarize.mockImplementation(async () => "written ahead");
  mockStatus.mockImplementation((params) => {
    const usedTokens = params.length * TOKENS_PER_ROW;
    const shouldCompact = usedTokens >= COMPACT_AT;
    return { usedTokens, maxTokens: WINDOW, percentage: usedTokens / 10_000, level: shouldCompact ? "compact" : "ok", shouldCompact, forceCompact: false };
  });
});
afterEach(() => { vi.unstubAllEnvs(); });

const run = (messages: CanonicalMessage[], mayWriteAhead = true, opId: string | undefined = op) =>
  compactHistory(messages, "m", null, opId, 0, true, "cli", undefined, mayWriteAhead);
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("compactHistory with a summary written ahead", () => {
  it("starts it past the prepare line without touching the view, once", async () => {
    await run(rows(NEAR - 1));
    expect(mockSummarize).not.toHaveBeenCalled();
    for (const n of [NEAR, NEAR + 1, NEAR + 2]) {
      const messages = rows(n);
      const out = await run(messages);
      expect(out.messages).toBe(messages);
      expect(out.compacted).toBe(false);
      expect(out.rewritten).toBe(false);
    }
    expect(mockSummarize).toHaveBeenCalledTimes(1);
  });

  it("the step does not wait for it", async () => {
    mockSummarize.mockImplementation(() => new Promise(() => {}));
    await expect(run(rows(NEAR))).resolves.toMatchObject({ compacted: false });
  });

  it("swaps it in at the line with no summarizer call, then keeps the same bytes in front of a growing tail", async () => {
    await run(rows(NEAR));
    await settle();
    mockSummarize.mockClear();

    const swapped = await run(rows(AT_LINE));
    expect(mockSummarize).not.toHaveBeenCalled();
    expect(swapped).toMatchObject({ compacted: true, rewritten: true });
    expect(JSON.stringify(swapped.messages[0])).toContain("written ahead");
    // Every row since the head it covers is there, verbatim.
    const kept = swapped.messages.at(-1);
    expect(kept).toEqual(rows(AT_LINE).at(-1));

    let before = swapped.messages;
    for (const n of [AT_LINE + 1, AT_LINE + 2]) {
      const { messages } = await run(rows(n));
      expect(messages).toHaveLength(before.length + 1);
      before.forEach((m, i) => expect(JSON.stringify(messages[i]), `row ${i}`).toBe(JSON.stringify(m)));
      before = messages;
    }
    expect(mockSummarize).not.toHaveBeenCalled();
  });

  it("the one after that is made from the pinned summary and the rows since", async () => {
    await run(rows(NEAR));
    await settle();
    const swapped = await run(rows(AT_LINE));
    const covered = AT_LINE - swapped.messages.length + (swapped.messages[0].messageId.startsWith("compact-summary-") ? 1 : 0);
    mockSummarize.mockClear();
    mockSummarize.mockResolvedValue("the second");
    await run(rows(covered + NEAR));
    await settle();
    expect(mockSummarize).toHaveBeenCalledTimes(1);
    expect(String(mockSummarize.mock.calls[0][0][0].content)).toContain("written ahead");
    const again = await run(rows(covered + AT_LINE + 1));
    expect(mockSummarize).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(again.messages[0])).toContain("the second");
  });

  it("still being written at the line: that one is waited for, not a second one started", async () => {
    let finish!: (v: string) => void;
    mockSummarize.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await run(rows(NEAR));
    const step = run(rows(AT_LINE));
    finish("just in time");
    expect(JSON.stringify((await step).messages[0])).toContain("just in time");
    expect(mockSummarize).toHaveBeenCalledTimes(1);
  });

  it("is ignored when the head is no longer the one it was made from", async () => {
    await run(rows(NEAR));
    await settle();
    mockSummarize.mockResolvedValue("written now");
    const out = await run(rows(AT_LINE, "other"));
    expect(mockSummarize).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(out.messages[0])).toContain("written now");
  });

  it("is ignored when the view would still be over the line with it", async () => {
    await run(rows(NEAR));
    await settle();
    mockSummarize.mockResolvedValue("written now");
    const out = await run(rows(AT_LINE * 3));
    expect(mockSummarize).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(out.messages[0])).toContain("written now");
  });

  it("is never used on a forced pass: the provider refused the view it was made for", async () => {
    await run(rows(NEAR));
    await settle();
    forceCompactNext(op, {});
    mockSummarize.mockResolvedValue("written now");
    const out = await run(rows(AT_LINE));
    expect(mockSummarize).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(out.messages[0])).toContain("written now");
  });

  it("is not started where the provider takes one request at a time, without an op, or when summaries are off", async () => {
    await run(rows(NEAR), false);
    await compactHistory(rows(NEAR), "m", null, undefined, 0, true, "cli", undefined, true);
    vi.stubEnv("LAX_LLM_COMPACTION", "0");
    await run(rows(NEAR));
    expect(mockSummarize).not.toHaveBeenCalled();
  });
});

describe("a summary written ahead that fails", () => {
  it("counts once on the breaker, never rejects, and stops being tried once the breaker trips", async () => {
    mockSummarize.mockRejectedValue(new Error("provider down"));
    for (let i = 1; i <= 3; i++) {
      await run(rows(NEAR + i));
      await settle();
      expect(compactionBreakerState(op)?.failures).toBe(i);
    }
    expect(compactionBreakerState(op)?.tripped).toBe(true);
    await run(rows(NEAR + 4));
    await settle();
    expect(mockSummarize).toHaveBeenCalledTimes(3);
  });

  it("counts once when a step was waiting for it, which then goes on as after any failed attempt", async () => {
    let finish!: (v: string | null) => void;
    mockSummarize.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await run(rows(NEAR));
    const messages = rows(AT_LINE);
    const step = run(messages);
    finish(null);
    expect((await step).messages).toBe(messages);
    expect(compactionBreakerState(op)?.failures).toBe(1);
    expect(mockSummarize).toHaveBeenCalledTimes(1);
  });

  it("given up by a forced pass, it does not count", async () => {
    mockSummarize.mockImplementationOnce((_m, { signal }) => new Promise((resolve) => signal!.addEventListener("abort", () => resolve(null))));
    await run(rows(NEAR));
    forceCompactNext(op, {});
    await run(rows(AT_LINE));
    await settle();
    expect(compactionBreakerState(op)).toBeUndefined();
  });
});
