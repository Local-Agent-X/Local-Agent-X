// A chat turn's call waits when background work holds the local model's one slot,
// and the server says so with a `provider_retry`. Qualification took that notice
// for invalid data, so a stage failed whenever the two met.
import { describe, expect, it } from "vitest";

import { chatEvidence, READ_NONCE, readSse } from "../scripts/local-qualification/chat-evidence.js";
import { streamOnce } from "../src/canonical-loop/adapters/openai-compat/stream-once.js";
import { runAsModelCaller, takeModelSlot, _resetModelSlotsForTests } from "../src/local-runtimes/gpu-slots.js";

type Frame = Record<string, unknown>;

/** As canonical-loop/chat-runner/event-pump.ts sends it. */
const wait = (over: Frame = {}): Frame => ({
  type: "provider_retry", attempt: 1, of: 1, waitMs: 0, retryAt: 1_795_000_000_000, reason: "local_gpu_busy_build", durable: false, ...over,
});
const meter = { type: "context_status", percentage: 0, level: "ok", usedTokens: 30, maxTokens: 32768, compacted: false };
const started = { type: "chat_op_started", opId: "op-read-1", startedAt: 1_000 };
const done = { type: "done", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } };
const provider = { type: "turn_provider", provider: "local", model: "qualification-fake:1b", rerouted: false };
const read = [
  {
    type: "tool_start", toolName: "read", toolCallId: "read-1", args: { path: "workspace/qualification-note.txt" },
    riskLevel: "low", context: "Read file: qualification-note.txt", requiresApproval: false, startedAt: 1_795_000_000_000,
  },
  {
    type: "tool_end", toolName: "read", toolCallId: "read-1", allowed: true, status: "ok", result: `1\t${READ_NONCE}\n2\t`,
    metadata: { path: "/tmp/qualification-note.txt", bytes: 28, total_lines: 2, lines_shown: 2 },
  },
];
const answer = { type: "stream", delta: READ_NONCE };

const sse = (events: Frame[]) => readSse(new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")));
const evidenceOf = async (...events: Frame[]) => chatEvidence(await sse(events));

const passes = { errorEvents: 0, safeReadLifecycle: true, readNonceSeen: true, forbiddenControlEvents: 0 };

describe("a wait for the local model's slot during qualification", () => {
  it.each(["local_gpu_busy_build", "local_gpu_busy", "local_model_reading"])("is no error in a plain turn: %s", async (reason) => {
    const evidence = await evidenceOf(meter, provider, started, wait({ reason }), { type: "stream", delta: "READY" }, done);
    expect(evidence).toMatchObject({ done: true, hasText: true, errorEvents: 0 });
  });

  it.each(["local_gpu_busy_build", "local_gpu_busy", "local_model_reading"])("passes the read turn before the read, after it, or both: %s", async (reason) => {
    const w = wait({ reason });
    expect(await evidenceOf(meter, started, w, ...read, answer, done)).toMatchObject(passes);
    expect(await evidenceOf(meter, provider, started, w, ...read, answer, done)).toMatchObject(passes);
    expect(await evidenceOf(meter, started, ...read, w, answer, done)).toMatchObject(passes);
    expect(await evidenceOf(meter, started, w, ...read, meter, w, answer, meter, done)).toMatchObject(passes);
  });

  it("passes a wait before the call that finishes a cut-off answer", async () => {
    const [head, tail] = [READ_NONCE.slice(0, 9), READ_NONCE.slice(9)].map((delta) => ({ type: "stream", delta }));
    expect(await evidenceOf(meter, started, ...read, head, wait(), tail, done)).toMatchObject(passes);
  });

  it("is what the server's own notice looks like", async () => {
    _resetModelSlotsForTests();
    const baseURL = "http://127.0.0.1:9/v1";
    const release = await takeModelSlot({ baseUrl: baseURL, slots: 1, caller: "work" });
    const stop = new AbortController();
    const reports: Frame[] = [];
    try {
      const call = runAsModelCaller("chat", () => streamOnce(
        { baseURL, model: "qualification-fake:1b", messages: [], tools: [], signal: stop.signal } as never,
        (report) => { reports.push(report as unknown as Frame); setImmediate(() => stop.abort()); },
        { isAborted: () => stop.signal.aborted },
      ));
      await call;
    } finally {
      release?.();
      _resetModelSlotsForTests();
    }
    expect(reports).toHaveLength(1);
    const { kind, ...notice } = reports[0];
    expect(kind).toBe("retry_notice");
    expect((await evidenceOf(wait(notice))).errorEvents).toBe(0);
  });

  it("does not pass where no model call can stand", async () => {
    for (const events of [
      [wait(), meter, started, ...read, answer, done],
      [meter, wait(), started, ...read, answer, done],
      [meter, started, ...read, answer, done, wait()],
    ]) expect((await evidenceOf(...events)).readNonceSeen).toBe(false);
    expect((await evidenceOf(meter, started, read[0], wait(), read[1], answer, done)).safeReadLifecycle).toBe(false);
    expect((await evidenceOf(meter, started, ...read, wait(), done)).readNonceSeen).toBe(false);
  });

  it.each<[string, Frame]>([
    ["a provider that failed", { attempt: 2, of: 3, waitMs: 8_000, reason: "overload" }],
    ["a failure's reason alone", { reason: "overload" }],
    ["the wait of a parked op", { durable: true }],
    ["a second try", { attempt: 2, of: 3 }],
    ["a delay", { waitMs: 500 }],
    ["a time that is none", { retryAt: "soon" }],
    ["the nonce for a reason", { reason: READ_NONCE }],
    ["the nonce beside it", { note: READ_NONCE }],
    ["a repaired request", { repair: "The picture was made smaller.", repairId: "r-1" }],
  ])("fails a stage on %s", async (_what, over) => {
    const plain = await evidenceOf(meter, started, wait(over), { type: "stream", delta: "READY" }, done);
    expect(plain.errorEvents).toBe(1);
    for (const events of [[meter, started, wait(over), ...read, answer, done], [meter, started, ...read, wait(over), answer, done]]) {
      expect((await evidenceOf(...events)).readNonceSeen).toBe(false);
      expect(chatEvidence(events).readNonceSeen, "unparsed").toBe(false);
    }
  });
});
