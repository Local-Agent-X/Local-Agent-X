import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { StreamEvent } from "../anthropic-client/types.js";

// Regression for the compaction data-loss bug: when the summarizer backend is
// unauthenticated, the Claude CLI surfaces "Not logged in · Please run /login".
// That error text was being accepted as an LLM "summary" and persisted OVER ~30
// real messages (irreversible loss) instead of falling back to the deterministic
// digest. summarizeOldMessages must return null on ANY transport failure.
//
// We stub the real seam the classifier consumes (streamAnthropicResponse) rather
// than mocking classifyWithLLM itself, so the guard that converts a transport
// `error` event into a failed (null) classification is exercised end to end.

// Per-call event queues for the stubbed Anthropic transport: call N of
// classifyWithLLM consumes transportCalls[N-1]. The user prompt of every call
// is captured so the retry-with-feedback wiring can be asserted.
let transportCalls: StreamEvent[][] = [];
let capturedPrompts: string[] = [];

vi.mock("../providers/resolve-provider-context.js", () => ({
  resolveProviderContext: vi.fn(async () => ({
    provider: "anthropic",
    apiKey: "cli",
    model: "claude-opus-4-6",
  })),
}));

vi.mock("../anthropic-client/index.js", () => ({
  // eslint-disable-next-line require-yield
  streamAnthropicResponse: vi.fn(async function* (args: {
    messages: { content: string }[];
  }): AsyncGenerator<StreamEvent> {
    capturedPrompts.push(String(args.messages[0]?.content ?? ""));
    const events = transportCalls.shift() ?? [];
    for (const ev of events) yield ev;
  }),
}));

import { buildSummaryTranscript, summarizeOldMessages } from "./compaction.js";
import { HARNESS_MARKERS, RETRIEVAL_RESULTS_INSTRUCTION, TOOL_RESULT_ROW_PREFIX, containsHarnessMarker } from "../harness-text.js";
import { markHarnessRow, type HarnessRowKind } from "../harness-rows.js";
import { LOCAL_SUMMARY_BUDGET } from "./summary-budget.js";

const OLD_MESSAGES: ChatCompletionMessageParam[] = Array.from(
  { length: 30 },
  (_, i) =>
    (i % 2 === 0
      ? { role: "user", content: `user message ${i}` }
      : { role: "assistant", content: `assistant message ${i}` }) as ChatCompletionMessageParam,
);

describe("summarizeOldMessages — an auth-error backend must never become a summary", () => {
  beforeEach(() => {
    transportCalls = [];
    capturedPrompts = [];
  });

  it("returns null when the CLI transport reports a logged-out auth error", async () => {
    // Post-fix transport surfaces the logged-out CLI as a structured error
    // event. summarizeOldMessages must return null so the /api/compact route
    // falls back to the deterministic [User]/[Agent] digest instead of
    // persisting "Not logged in · Please run /login" as the conversation.
    transportCalls = [[{ type: "error", error: "Not logged in · Please run /login" }]];
    const summary = await summarizeOldMessages(OLD_MESSAGES, { sessionId: null });
    expect(summary).toBeNull();
    // A transport failure is terminal — the rewrite guard must NOT burn a
    // second 30s attempt on a backend that already declined.
    expect(capturedPrompts).toHaveLength(1);
  });

  it("returns null even if a partial reply streamed before the error", async () => {
    // A mid-stream failure (partial text, then an error) is still a failure —
    // a truncated half-summary must NOT be accepted as the compaction digest.
    // This fails without the classifier's error-event guard (the partial text
    // would be returned as a real summary).
    transportCalls = [
      [
        { type: "text", delta: "Partial summary that never fin" },
        { type: "error", error: "network error mid-stream" },
      ],
    ];
    const summary = await summarizeOldMessages(OLD_MESSAGES, { sessionId: null });
    expect(summary).toBeNull();
  });

  it("still returns a real summary on the happy path (no regression)", async () => {
    transportCalls = [
      [
        { type: "text", delta: "User asked X; agent did Y; constraint Z remains open." },
        { type: "done", stopReason: "end_turn" },
      ],
    ];
    const summary = await summarizeOldMessages(OLD_MESSAGES, { sessionId: null });
    expect(summary).toBe("User asked X; agent did Y; constraint Z remains open.");
    expect(capturedPrompts).toHaveLength(1);
  });
});

describe("summarizeOldMessages — degenerate-output guard (looping model output)", () => {
  // Single-line short-period repetition: gzips to ~2% of its size, so
  // detectDegenerateRewrite's compression check flags it as looping output.
  const LOOPING_SUMMARY = "DECISIONS: the same bullet again. ".repeat(120);

  beforeEach(() => {
    transportCalls = [];
    capturedPrompts = [];
  });

  it("retries a looping first output with rejection feedback, then accepts the fix", async () => {
    transportCalls = [
      [{ type: "text", delta: LOOPING_SUMMARY }, { type: "done", stopReason: "end_turn" }],
      [{ type: "text", delta: "DECISIONS: use vitest. CONSTRAINTS: none." }, { type: "done", stopReason: "end_turn" }],
    ];
    const summary = await summarizeOldMessages(OLD_MESSAGES, { sessionId: null });
    expect(summary).toBe("DECISIONS: use vitest. CONSTRAINTS: none.");
    expect(capturedPrompts).toHaveLength(2);
    // The second attempt's prompt carries the rejection reason so the model
    // can steer away from the failure, while still containing the transcript.
    expect(capturedPrompts[1]).toMatch(/previous summary was rejected/);
    expect(capturedPrompts[1]).toMatch(/loop/i);
    expect(capturedPrompts[1]).toContain("user message 0");
  });

  it("returns null (breaker food) when both attempts loop — never a degenerate summary", async () => {
    transportCalls = [
      [{ type: "text", delta: LOOPING_SUMMARY }, { type: "done", stopReason: "end_turn" }],
      [{ type: "text", delta: LOOPING_SUMMARY }, { type: "done", stopReason: "end_turn" }],
    ];
    const summary = await summarizeOldMessages(OLD_MESSAGES, { sessionId: null });
    expect(summary).toBeNull();
    // Hard bound: exactly maxAttempts (2) calls, never a third.
    expect(capturedPrompts).toHaveLength(2);
  });
});

describe("summarizeOldMessages — bounded transcript (local 16k dispatch window)", () => {
  beforeEach(() => {
    transportCalls = [];
    capturedPrompts = [];
  });

  it("clips tool results so the prompt fits, keeping every user constraint", async () => {
    const snapshot = "x".repeat(40_000);
    const heavy: ChatCompletionMessageParam[] = [
      { role: "user", content: "never touch mail from jenny" },
      ...Array.from({ length: 30 }, (_, i) =>
        (i % 2 === 0
          ? { role: "assistant", content: `[called browser({"action":"snapshot"})]` }
          : { role: "user", content: `[tool result] ${snapshot}` }) as ChatCompletionMessageParam),
      { role: "user", content: "also skip anything with attachments" },
    ];
    const transcript = buildSummaryTranscript(heavy);
    expect(transcript.length).toBeLessThanOrEqual(30_000 + 200);
    expect(transcript).toContain("never touch mail from jenny");
    expect(transcript).toContain("also skip anything with attachments");
  });

  // 2026-09-23: memory_search's envelope is ~480 chars of harness instruction,
  // longer than a tool row's whole 400-char allowance. The clip kept the
  // envelope and cut every retrieved value, so a compacted history showed a
  // search that had "returned" nothing but its own disclaimer.
  it("spends a tool row's budget on retrieved facts, not on the harness envelope", () => {
    const hit = "[1] source=entity:a1c — Total T 891 ng/dL, Free T 19.1 pg/mL (from 14.6 then 8.6)";
    const wrapped =
      `<search_results count="6" query="testosterone test levels trend">
` +
      `${RETRIEVAL_RESULTS_INSTRUCTION}

` +
      `${hit}
` +
      `</search_results>`;
    expect(wrapped.indexOf("891")).toBeGreaterThan(400);

    const transcript = buildSummaryTranscript([{ role: "tool", tool_call_id: "t1", content: wrapped } as ChatCompletionMessageParam]);

    expect(transcript).toContain("891");
    expect(transcript).not.toContain("DO NOT paste these snippets verbatim");
    expect(transcript).not.toContain("<search_results");
  });

  // A fact the harness stated about a call is the one part of its row a
  // summary must not lose. Every such marker in the registry is tried, so a
  // new one is covered the day it is registered.
  describe("a fact the harness stated about a call survives the summary", () => {
    const facts = HARNESS_MARKERS.filter((m) => m.kind === "fact");
    const longOutput = "the worker's own report, at length. ".repeat(60);

    it("has fact markers to try, so the cases below cannot pass by being empty", () => {
      expect(facts.length).toBeGreaterThan(5);
      expect(longOutput.length).toBeGreaterThan(LOCAL_SUMMARY_BUDGET.rowChars.tool * 4);
    });

    it.each(facts.map((m) => [m.id, m.sample] as const))("%s: kept whole after a result far longer than the row's allowance", (_id, sample) => {
      const transcript = buildSummaryTranscript([{ role: "tool", tool_call_id: "t1", content: `${longOutput}\n\n${sample}` } as ChatCompletionMessageParam]);
      expect(transcript).toContain(sample.trim());
      expect(transcript).toContain("chars clipped");
    });

    it.each(facts.map((m) => [m.id, m.sample] as const))("%s: kept on the canonical loop's tool-result row too, written once", (_id, sample) => {
      const row = `${TOOL_RESULT_ROW_PREFIX} ${sample}\n\nshort output`;
      const transcript = buildSummaryTranscript([{ role: "user", content: row } as ChatCompletionMessageParam]);
      expect(transcript.split(sample.trim())).toHaveLength(2);
      expect(transcript).toContain("short output");
    });

    it("keeps two different facts on one row, in the order they were stated", () => {
      const [first, second] = [facts[0].sample.trim(), facts[1].sample.trim()];
      const transcript = buildSummaryTranscript([{ role: "tool", tool_call_id: "t1", content: `${second} ${longOutput} ${first} ${second}` } as ChatCompletionMessageParam]);
      expect(transcript.indexOf(second)).toBeGreaterThan(-1);
      expect(transcript.indexOf(first)).toBeGreaterThan(transcript.indexOf(second));
      expect(transcript.split(second)).toHaveLength(2);
    });

    it("still drops framing, which states nothing", () => {
      for (const marker of HARNESS_MARKERS.filter((m) => m.kind === "framing")) {
        const transcript = buildSummaryTranscript([{ role: "tool", tool_call_id: "t1", content: `${marker.sample}\nthe output` } as ChatCompletionMessageParam]);
        // Some samples carry prose after their label; the label is what goes.
        expect(containsHarnessMarker(transcript), marker.id).toBe(false);
        expect(transcript, marker.id).toMatch(/^\[tool\]: [\s\S]*the output$/);
      }
    });

    it("leaves a person's own row alone: a fact quoted there is their words", () => {
      const said = `why did it say ${facts[0].sample.trim()}?`;
      expect(buildSummaryTranscript([{ role: "user", content: said }])).toBe(`[user]: ${said}`);
    });
  });

  it("drops the oldest non-user rows before any user row when clipping is not enough", () => {
    const rows: ChatCompletionMessageParam[] = [
      { role: "user", content: "constraint A" },
      ...Array.from({ length: 200 }, () => ({ role: "assistant", content: "y".repeat(800) }) as ChatCompletionMessageParam),
      { role: "user", content: "constraint B" },
    ];
    const transcript = buildSummaryTranscript(rows);
    expect(transcript.length).toBeLessThanOrEqual(30_000 + 200);
    expect(transcript).toMatch(/^\[\d+ older messages omitted/);
    expect(transcript).toContain("constraint A");
    expect(transcript).toContain("constraint B");
  });

  // A two-hour tool turn carries a digest and a nudge every few steps, all in
  // the user's role (2026-12-30): kept to the last as the user's words, they
  // left no room for a single thing the model had done.
  describe("rows the harness wrote", () => {
    const row = (content: string): ChatCompletionMessageParam => ({ role: "user", content });
    const note = (kind: HarnessRowKind, content: string) => markHarnessRow(row(content), kind);
    const work = (n: number, size = 300) => Array.from({ length: n }, (_, i): ChatCompletionMessageParam[] => [
      { role: "assistant", content: `step ${i} tried ${"y".repeat(size)}` },
      { role: "tool", tool_call_id: `t${i}`, content: `step ${i} gave ${"z".repeat(size)}` },
    ]).flat();

    it.each(["nudge", "recall", "digest"] as const)("%s rows go before the work, whatever their age", (kind) => {
      const rows = [
        row("find why it freezes"),
        ...work(20),
        ...Array.from({ length: 50 }, (_, i) => note(kind, `standing note ${i} ${"n".repeat(900)}`)),
        row("and keep the map"),
      ];
      const transcript = buildSummaryTranscript(rows);
      expect(transcript.length).toBeLessThanOrEqual(LOCAL_SUMMARY_BUDGET.transcriptChars + 200);
      for (let i = 0; i < 20; i++) {
        expect(transcript).toContain(`step ${i} tried`);
        expect(transcript).toContain(`step ${i} gave`);
      }
      expect(transcript).toContain("find why it freezes");
      expect(transcript).toContain("and keep the map");
    });

    it("the user's words outlast the harness's rows and the work", () => {
      const rows = [row("never delete the map"), ...work(200), ...Array.from({ length: 50 }, (_, i) => note("digest", `d${i} ${"n".repeat(900)}`)), row("go on")];
      const transcript = buildSummaryTranscript(rows);
      expect(transcript).toContain("never delete the map");
      expect(transcript).toContain("[user]: go on");
      expect(transcript).toContain("step 199 gave");
      expect(transcript).not.toMatch(/^\[user\]: d\d+ /m);
    });

    it("one that carries work, or what the chat is about, is not taken for a standing note", () => {
      const rows = [
        note("context", `the inbox item ${"c".repeat(500)}`), row("why?"), ...work(10),
        note("completion", "the worker finished: 3 tests failed"), note("cutoff", "I was about to blame the driver"), note("search", "searched for driver bugs"),
        ...Array.from({ length: 60 }, (_, i) => note("digest", `d${i} ${"n".repeat(900)}`)),
      ];
      const transcript = buildSummaryTranscript(rows);
      for (const kept of ["the inbox item", "3 tests failed", "blame the driver", "searched for driver bugs"]) expect(transcript).toContain(kept);
    });

    it("one between an ask and its reply is no reply, and hides none", () => {
      const answered = [row("is it done?"), note("digest", `d ${"n".repeat(1_900)}`), { role: "assistant", content: "yes, done" } as ChatCompletionMessageParam,
        ...Array.from({ length: 40 }, () => note("digest", "n".repeat(900)))];
      expect(buildSummaryTranscript(answered)).toContain("[user]: is it done?\n\n[assistant]: yes, done");
      const cut = [row("is it done?"), note("digest", `d ${"n".repeat(900)}`), ...work(200)];
      expect(buildSummaryTranscript(cut)).toContain("[user]: is it done?\n[assistant's reply omitted");
    });
  });

  it("says what a stored assistant row ran, which is not in its text", () => {
    const transcript = buildSummaryTranscript([{ role: "assistant", content: "", tool_calls: [
      { id: "a", type: "function", function: { name: "bash", arguments: '{"command":"npm test"}' } },
      { id: "b", type: "function", function: { name: "write", arguments: "x".repeat(900) } },
    ] }]);
    expect(transcript).toContain('[called bash({"command":"npm test"})]');
    expect(transcript).toContain(`[called write(${"x".repeat(200)}…)]`);
  });

  // Keeping a user row but dropping its reply made an answered ask look
  // outstanding; the summarizer then listed it, and a later short reply got
  // answered with it (2026-09-27, a resume question from hours earlier).
  it("marks a kept ask whose reply was dropped as answered at the time", () => {
    const rows: ChatCompletionMessageParam[] = [
      { role: "user", content: "do you have my resume" },
      { role: "assistant", content: "x".repeat(800) },
      ...Array.from({ length: 200 }, () => ({ role: "assistant", content: "y".repeat(800) }) as ChatCompletionMessageParam),
      { role: "user", content: "latest ask" },
      { role: "assistant", content: "kept reply" },
    ];
    const transcript = buildSummaryTranscript(rows);
    expect(transcript).toContain("[user]: do you have my resume\n[assistant's reply omitted — it was given at the time]");
    expect(transcript).toContain("[user]: latest ask\n\n[assistant]: kept reply");
    expect(transcript).not.toContain("latest ask\n[assistant's reply omitted");
  });

  it("rejects a reply that continues the conversation instead of summarizing", async () => {
    const continuation = "I've selected the matching promotion messages. Now I'll archive them.\n\n[called browser({\"action\":\"click\",\"ref\":867})]";
    transportCalls = [
      [{ type: "text", delta: continuation }, { type: "done", stopReason: "end_turn" }],
      [{ type: "text", delta: continuation }, { type: "done", stopReason: "end_turn" }],
    ];
    expect(await summarizeOldMessages(OLD_MESSAGES, { sessionId: null })).toBeNull();
    expect(capturedPrompts).toHaveLength(2);
    expect(capturedPrompts[1]).toMatch(/continued the conversation/);
  });
});

// muse, grade-school, run 20: the summarizer answered NOTHING_NOTABLE — the
// prompt's escape hatch for an EMPTY stretch — for 56 messages of file reads,
// test runs and its own analysis of a failing suite. That one word replaced
// ~8,900 tokens of history, and the model then re-read the same files up to 30
// times in a run.
describe("summarizeOldMessages — 'nothing notable' over real work is rejected", () => {
  const text = (delta: string): StreamEvent[] => [{ type: "text", delta } as StreamEvent, { type: "done", stopReason: "end_turn" } as StreamEvent];
  // A segment with real work in it: tool results and analysis, not chatter.
  const WORK: ChatCompletionMessageParam[] = Array.from({ length: 12 }, (_, i) => (
    i % 2 === 0
      ? { role: "user", content: `[tool result] [ok, path="C:/w/grade_school.py", bytes=680] class School:
    def added(self):
        return list(self._names)  # line ${i} of the file the agent just read` }
      : { role: "assistant", content: `[called bash({"command":"python -m unittest grade_school_test"})] the suite fails: added() returns names where the tests expect booleans, attempt ${i}` }
  ) as ChatCompletionMessageParam);

  beforeEach(() => {
    transportCalls = [];
    capturedPrompts = [];
  });

  it("retries with feedback, and takes the corrected summary", async () => {
    transportCalls = [text("NOTHING_NOTABLE"), text("CURRENT_TASK_STATE: mid-way through fixing added().")];
    const out = await summarizeOldMessages(WORK, { sessionId: null });
    expect(out).toMatch(/CURRENT_TASK_STATE/);
    expect(capturedPrompts[1]).toMatch(/real work|summarize what was decided/i);
  });

  it("returns null when it insists, so the caller keeps history instead of a summary that says nothing", async () => {
    transportCalls = [text("NOTHING_NOTABLE"), text("NOTHING_NOTABLE")];
    expect(await summarizeOldMessages(WORK, { sessionId: null })).toBeNull();
  });

  it("still accepts it for a genuinely thin segment", async () => {
    transportCalls = [text("NOTHING_NOTABLE")];
    const thin: ChatCompletionMessageParam[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ];
    expect(await summarizeOldMessages(thin, { sessionId: null })).toBe("NOTHING_NOTABLE");
  });
});
