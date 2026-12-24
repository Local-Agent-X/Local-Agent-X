// F1 — the load-bearing property of the conversation prompt-cache fix under
// COMPACTION, which is the only regime where the 4.85M-write bug occurs.
//
// The turn loop never persists the compacted view: every turn rebuilds from
// readOpMessages and re-runs compactHistory. So the summary is pinned per op
// (compact-summary-cache.ts) and folded in front of every later view: the
// same bytes at message index 0, in front of a tail that only grows, until the
// summarized view itself fills. Without the pin the summarizer saw a different
// head every turn and wrote different bytes at index 0 every turn — the cached
// region diverged at index 0, so the Anthropic message-tier breakpoint could
// never hit, and one summarizer call burned per turn forever.
//
// Mutation check (this file must go red on the old code): make compactHistory
// ask "is this round over the line?" before it looks for the pin. The round
// after a summary then sends the whole history again (the 2026-12-24 worker).
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../context-manager/status.js", () => ({ getContextStatus: vi.fn() }));
vi.mock("../../context-manager/compaction.js", () => ({ summarizeOldMessages: vi.fn() }));
const carryMock = vi.hoisted(() => vi.fn<(opId: string | undefined) => string>(() => ""));
vi.mock("./changed-files-line.js", () => ({ changedFilesCarry: carryMock }));

const loggerMock = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../../logger.js", () => ({ createLogger: () => loggerMock }));

import { compactHistory, forceCompactNext } from "./compact-history.js";
import { clearSummaryCache } from "./compact-summary-cache.js";
import { canonicalToTransport } from "../adapters/canonical-to-transport.js";
import { markConversationCache } from "../../anthropic-client/cache-breakpoints.js";
import { getContextStatus } from "../../context-manager/status.js";
import { summarizeOldMessages } from "../../context-manager/compaction.js";
import type { CanonicalMessage } from "../contract-types.js";

const mockStatus = vi.mocked(getContextStatus);
const mockSummarize = vi.mocked(summarizeOldMessages);

const u = (id: string, text: string): CanonicalMessage => ({ messageId: id, role: "user", content: { text } });
const a = (id: string, text: string): CanonicalMessage => ({ messageId: id, role: "assistant", content: { text } });

const status = (percentage: number, shouldCompact: boolean) =>
  ({ usedTokens: 1, maxTokens: 1, percentage, level: "compact" as const, shouldCompact, forceCompact: false });

const MODEL = "claude-sonnet-4-6";
const OP = "op-stability";
const REFILL_ROWS = 20;
const opensWithSummary = (params: Array<{ content?: unknown }>) =>
  String(params[0]?.content ?? "").startsWith("[Earlier conversation auto-summarized");

// A long op past the threshold, growing by one assistant + one user row per
// turn — the ordinary continuation shape.
function historyAt(turn: number): CanonicalMessage[] {
  const msgs: CanonicalMessage[] = [u("u0", "ship the thing")];
  for (let i = 0; i < 10 + turn * 2; i++) {
    msgs.push(i % 2 === 0 ? a(`a${i}`, `step ${i}`) : u(`u${i + 1}`, `next ${i}`));
  }
  return msgs;
}

beforeEach(() => {
  mockStatus.mockReset();
  mockSummarize.mockReset();
  loggerMock.debug.mockReset();
  loggerMock.error.mockReset();
  clearSummaryCache();
  carryMock.mockReset();
  carryMock.mockReturnValue("");
  // The op's rows as stored are past "Compact at"; a view that opens with the
  // summary is under it until it has refilled to REFILL_ROWS.
  mockStatus.mockImplementation((params) => status(80, !opensWithSummary(params) || params.length >= REFILL_ROWS));
  // Deterministic summarizer: its bytes are a pure function of the head it is
  // given, so a per-turn re-summarize is DETECTABLE at index 0.
  let n = 0;
  mockSummarize.mockImplementation(async (head) => `summary#${++n} of ${head.length} rows`);
});

describe("compactHistory — summary stability across consecutive compacted turns", () => {
  it("summarizes ONCE and keeps index 0 byte-identical over three compacted turns", async () => {
    const views: CanonicalMessage[][] = [];
    for (let turn = 0; turn < 3; turn++) {
      const out = await compactHistory(historyAt(turn), MODEL, null, OP);
      expect(out.compacted, `turn ${turn} must actually compact`).toBe(true);
      views.push(out.messages);
    }

    // Index 0 (the summary boundary row) is byte-identical turn over turn —
    // asserted FIRST so the mutation's first divergence is reported there.
    expect(JSON.stringify(views[1][0])).toBe(JSON.stringify(views[0][0]));
    expect(JSON.stringify(views[2][0])).toBe(JSON.stringify(views[1][0]));

    // The summarizer ran exactly once — turns 2 and 3 reused the pinned head.
    expect(mockSummarize).toHaveBeenCalledTimes(1);

    // …and the whole earlier view is a strict PREFIX of the later one: the
    // cached region only ever grows at the end, which is exactly what the
    // message-tier breakpoint needs.
    for (let t = 1; t < 3; t++) {
      expect(views[t].length).toBeGreaterThan(views[t - 1].length);
      for (let i = 0; i < views[t - 1].length; i++) {
        expect(JSON.stringify(views[t][i]), `turn ${t} diverged at index ${i}`)
          .toBe(JSON.stringify(views[t - 1][i]));
      }
    }
  });

  it("carries the changed files into the block, captured once: a file written later does not move index 0", async () => {
    carryMock.mockReturnValueOnce("[Files you have changed in this request: a.ts.]\n--- a.ts\nexport const a = 1;\n");
    carryMock.mockReturnValue("[Files you have changed in this request: a.ts, b.ts.]\n--- b.ts\nexport const b = 2;\n");
    const first = await compactHistory(historyAt(0), MODEL, null, OP);
    const second = await compactHistory(historyAt(1), MODEL, null, OP);
    const block = JSON.stringify(first.messages[0]);
    expect(block).toContain("export const a = 1;");
    expect(JSON.stringify(second.messages[0])).toBe(block);
    expect(carryMock).toHaveBeenCalledTimes(1);
  });

  it("summarizes again only when the summarized view has filled, from the old summary and the rows since", async () => {
    const first = await compactHistory(historyAt(0), MODEL, null, OP);
    // Eight more rows than the summary left in view: still under the line.
    const grown = await compactHistory(historyAt(4), MODEL, null, OP);
    expect(mockSummarize).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(grown.messages[0])).toBe(JSON.stringify(first.messages[0]));

    // Refilled: one miss, one re-write, then stable again. That is the
    // honest "normal price of compaction".
    const later = await compactHistory(historyAt(10), MODEL, null, OP);
    expect(mockSummarize).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(later.messages[0])).not.toBe(JSON.stringify(first.messages[0]));
    // The second summary starts from the first, not from row 0 again: the
    // summarizer's transcript is bounded and drops the oldest rows first.
    const segment = mockSummarize.mock.calls[1][0];
    expect(String(segment[0].content)).toContain("summary#1 of 5 rows");
    expect(segment.length).toBe(1 + 20); // the old summary, then rows 5..24

    // Stable again immediately after.
    const after = await compactHistory(historyAt(11), MODEL, null, OP);
    expect(mockSummarize).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(after.messages[0])).toBe(JSON.stringify(later.messages[0]));
  });

  // The 2026-12-24 worker, round 6 → round 7. Round 6 was sized by the
  // provider's own count (401k, over the line) and summarized. Round 7 had no
  // such count and the characters estimate of the same history read 282k,
  // under the line: the summary was dropped and all of it sent again.
  it("keeps the summary on a later round whose size reading says the history fits", async () => {
    const rows = (n: number): CanonicalMessage[] => historyAt(n).map((m, i) => ({ ...m, turnIdx: Math.floor(i / 2), seqInTurn: i % 2 }));
    // Over the line only when the provider's count is there to say so.
    mockStatus.mockImplementation((_params, _model, anchor) => status(80, anchor !== undefined));
    const measured = { turnIdx: 4, contextTokens: 401_000, viewShape: "" };
    const round6 = await compactHistory(rows(0), MODEL, measured, OP);
    expect(round6.compacted).toBe(true);
    expect(mockSummarize).toHaveBeenCalledTimes(1);

    const round7 = await compactHistory(rows(1), MODEL, null, OP);
    expect(round7.compacted).toBe(true);
    expect(mockSummarize).toHaveBeenCalledTimes(1);
    expect(round7.messages.length).toBe(round6.messages.length + 2);
    for (let i = 0; i < round6.messages.length; i++) {
      expect(JSON.stringify(round7.messages[i]), `diverged at index ${i}`).toBe(JSON.stringify(round6.messages[i]));
    }
  });

  // What makes the provider's count usable after the view is reshaped: it is
  // taken only for a view of the shape it measured.
  it("sizes a summarized view by the last turn's usage when that turn was sent this shape, and by the estimate when it was not", async () => {
    const rows = (n: number): CanonicalMessage[] => historyAt(n).map((m, i) => ({ ...m, turnIdx: Math.floor(i / 2), seqInTurn: i % 2 }));
    const round6 = await compactHistory(rows(0), MODEL, null, OP);
    expect(round6.viewShape).toBeTruthy();
    mockStatus.mockClear();

    await compactHistory(rows(1), MODEL, { turnIdx: 5, contextTokens: 127_000, viewShape: round6.viewShape as string }, OP);
    expect(mockStatus.mock.calls.at(-1)?.[2]).toEqual({ anchorTokens: 127_000, estimateFrom: expect.any(Number) });

    mockStatus.mockClear();
    await compactHistory(rows(1), MODEL, { turnIdx: 5, contextTokens: 401_000, viewShape: "" }, OP);
    expect(mockStatus.mock.calls.at(-1)?.[2]).toBeUndefined();
  });

  // The runtime shape this whole chunk is for: compacted view → wire →
  // breakpoint. Everything at or above the marker must be byte-identical turn
  // over turn, which is what makes cacheRead pay instead of cacheCreate.
  it("keeps the MARKED wire prefix byte-identical across three compacted turns", async () => {
    const marked: Array<{ prefix: string; idx: number }> = [];
    for (let turn = 0; turn < 3; turn++) {
      const out = await compactHistory(historyAt(turn), MODEL, null, OP);
      // The loop appends its volatile digest row below the compacted view and
      // declares ephemeralTailMessages = 1 (build-input.ts).
      const wire = canonicalToTransport(
        [...out.messages, { messageId: `sa-${turn}`, role: "user", content: { text: `[SITUATIONAL CONTEXT turn ${turn}]` } }],
        undefined,
      );
      const body = markConversationCache(
        wire.map(m => ({ role: m.role === "assistant" ? "assistant" as const : "user" as const, content: m.content ?? "" })),
        true,
        1,
      );
      const idx = body.findIndex(m =>
        Array.isArray(m.content) && m.content.some(b => (b as { cache_control?: unknown }).cache_control));
      expect(idx).toBe(body.length - 2);
      // Compare the CACHED CONTENT (the marker itself moves down by design).
      marked.push({ idx, prefix: JSON.stringify(wire.slice(0, idx + 1)) });
    }
    // Turn 1's cached region is a byte-exact PREFIX of turn 2's and turn 3's:
    // it only grows at the end, it never diverges.
    const rows = (s: string) => JSON.parse(s) as unknown[];
    for (const t of [1, 2]) {
      const prev = rows(marked[t - 1].prefix);
      const next = rows(marked[t].prefix);
      expect(next.length).toBeGreaterThan(prev.length);
      for (let i = 0; i < prev.length; i++) {
        expect(JSON.stringify(next[i]), `turn ${t} diverged at wire index ${i}`)
          .toBe(JSON.stringify(prev[i]));
      }
    }
    expect(marked[2].idx).toBeGreaterThan(marked[0].idx);
  });

  it("never reuses a summary across ops (per-op key, hash-verified head)", async () => {
    await compactHistory(historyAt(0), MODEL, null, "op-A");
    await compactHistory(historyAt(0), MODEL, null, "op-B");
    expect(mockSummarize).toHaveBeenCalledTimes(2);
  });

  // Overflow recovery: the provider rejected the conversation as over-window and
  // adapter-throw-recovery retries WITHOUT appending anything. A pinned boundary
  // would rebuild the identical view that just overflowed and the retry cap would
  // exhaust on identical payloads, so a forced pass must never reuse.
  it("ignores the pin on a forced pass, so an overflow retry actually shrinks", async () => {
    const history = historyAt(0);
    const normal = await compactHistory(history, MODEL, null, OP);
    expect(normal.compacted).toBe(true);

    // Same history, nothing appended — exactly what the overflow retry re-sends.
    forceCompactNext(OP);
    const retry = await compactHistory(history, MODEL, null, OP);
    expect(retry.compacted).toBe(true);
    expect(retry.messages.length).toBeLessThan(normal.messages.length);
    expect(JSON.stringify(retry.messages)).not.toBe(JSON.stringify(normal.messages));

    // The forced pass re-summarized rather than reusing the pin — that is what
    // makes the retry a different payload. (The turn AFTER a forced pass goes
    // back to the normal keep tier; the tier is a function of context pressure,
    // not of the pin, so its row count legitimately returns to the wider view.)
    expect(mockSummarize).toHaveBeenCalledTimes(2);
  });

  it("stays stateless for callers without an opId", async () => {
    await compactHistory(historyAt(0), MODEL, null, undefined);
    await compactHistory(historyAt(1), MODEL, null, undefined);
    expect(mockSummarize).toHaveBeenCalledTimes(2);
  });
});
