import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { runModelCall, modelCallSignals, type ModelCall } from "./model-call.js";
import { extractText } from "./content-extract.js";
import { TROUBLE_TO_OTHERS } from "../public/others-words.js";
import type { Adapter, AdapterReport, TurnInput, TurnResult } from "../adapter-contract.js";
import type { Op } from "../../ops/types.js";
import { clearExternalIngestion, externalSourcesOf, hasExternalIngestion, isExternalIngestingTool } from "../../data-lineage/external.js";
import { PROVIDER_SEARCH_TOOL } from "../../providers/provider-web-search.js";
import { drainInjectsIntoTurn } from "./inject-drain.js";
import { INTERRUPTED_WORK_NOTE, interruptedWorkNote, noteReplyEnded } from "./interrupted-work.js";
import { drainInjects, pushInject } from "../../agent-loop/inject-queue.js";
import { trackOpForSession } from "../../ops/session-bridge.js";
import { insertOpTurn, readOpMessages } from "../store.js";

let seq = 0;
const freshOp = (): Op => ({ id: `op-model-call-${seq++}`, type: "chat_turn", lane: "interactive" }) as unknown as Op;
const input = (op: Op): TurnInput => ({ opId: op.id, turnIdx: 0, messages: [], tools: [] });

function scriptedAdapter(reports: AdapterReport[], result: Partial<TurnResult> = {}): Adapter {
  return {
    name: "scripted",
    version: "0",
    runTurn: vi.fn(async (_in: TurnInput, report: (r: AdapterReport) => void) => {
      for (const r of reports) report(r);
      return { providerState: {}, ...result } as TurnResult;
    }),
    abort: vi.fn(async () => {}),
  };
}

function makeDeps() {
  return {
    emit: vi.fn(),
    publishStreamChunk: vi.fn(),
    createIdleWatchdog: vi.fn(() => ({ noteActivity: vi.fn(), disarm: vi.fn() })),
    readIdleTimeoutMs: vi.fn(() => 600000),
    extractText,
  };
}

async function returned(adapter: Adapter, deps = makeDeps()): Promise<ModelCall> {
  const outcome = await runModelCall(freshOp(), adapter, input(freshOp()), 0, deps);
  if (outcome.kind !== "returned") throw new Error("expected a returned model call");
  return outcome.call;
}

describe("runModelCall — folding the report stream", () => {
  it("forwards stream, reasoning and redact chunks to the bus and collects the rest", async () => {
    const deps = makeDeps();
    const call = await returned(scriptedAdapter([
      { kind: "stream_chunk", body: { delta: "hi" } },
      { kind: "reasoning_chunk", delta: "thinking" },
      { kind: "stream_redact", replacementText: "clean" },
      { kind: "message_finalized", message: { role: "assistant", content: { text: "Hello " } } },
      { kind: "message_finalized", message: { role: "user", content: { text: "ignored" } } },
      { kind: "message_finalized", message: { role: "assistant", content: "world" } },
      { kind: "tool_call_requested", call: { toolCallId: "c1", tool: "read_file", args: {} } },
      { kind: "tool_observed", tool: "mcp__x__y" },
    ] as AdapterReport[]), deps);

    expect(deps.publishStreamChunk.mock.calls.map(c => c[1])).toEqual([
      { delta: "hi" },
      { reasoning: true, delta: "thinking" },
      { replace: true, text: "clean" },
    ]);
    expect(call.finalized).toHaveLength(3);
    expect(call.assistantText).toBe("Hello world");
    expect(call.toolCalls.map(c => c.toolCallId)).toEqual(["c1"]);
    expect(call.observedTools).toEqual(["mcp__x__y"]);
    expect(call.sawReasoning).toBe(true);
    expect(call.adapterError).toBeNull();
  });

  it("shows the provider's own search as it runs and keeps it on the step's reply, for the chat only", async () => {
    const deps = makeDeps();
    const call = await returned(scriptedAdapter([
      { kind: "tool_observed", tool: "WebSearch", arguments: "{\"query\":\"mckinney restaurants\"}" },
      { kind: "message_finalized", message: { role: "assistant", content: { text: "Try Harvest.", toolCalls: [] } } },
    ] as AdapterReport[]), deps);

    const shown = deps.publishStreamChunk.mock.calls.map(c => c[1] as { providerSearch?: { id: string; args: unknown } });
    expect(shown).toEqual([{ providerSearch: { id: expect.stringMatching(/^provider-search-/), args: { query: "mckinney restaurants" } } }]);
    expect(call.finalized[0].content).toEqual({ text: "Try Harvest.", toolCalls: [], webSearches: [{ query: "mckinney restaurants" }] });
    expect(call.assistantText).toBe("Try Harvest.");
    expect(call.observedTools).toEqual(["WebSearch"]);
  });

  it("an observed tool that is not the provider's search is recorded and not shown", async () => {
    const deps = makeDeps();
    const call = await returned(scriptedAdapter([
      { kind: "tool_observed", tool: "mcp__x__y", arguments: "{}" },
      { kind: "message_finalized", message: { role: "assistant", content: { text: "done" } } },
    ] as AdapterReport[]), deps);
    expect(deps.publishStreamChunk).not.toHaveBeenCalled();
    expect(call.finalized[0].content).toEqual({ text: "done" });
  });

  it("says a tool call is being written once per stretch, not once per piece", async () => {
    const deps = makeDeps();
    const beats = Array.from({ length: 50 }, () => ({ kind: "heartbeat", writing: "write" }) as AdapterReport);
    await returned(scriptedAdapter(beats), deps);
    expect(deps.publishStreamChunk.mock.calls.map(c => c[1])).toEqual([{ writing: "write" }]);
  });

  it("counts a heartbeat as reasoning without publishing anything", async () => {
    const deps = makeDeps();
    const call = await returned(scriptedAdapter([{ kind: "heartbeat" }]), deps);
    expect(call.sawReasoning).toBe(true);
    expect(deps.publishStreamChunk).not.toHaveBeenCalled();
  });

  it("records a reported error and emits it as an `error` event", async () => {
    const deps = makeDeps();
    const call = await returned(scriptedAdapter([
      { kind: "error", code: "bad_request", message: "nope", retryable: false },
    ] as AdapterReport[]), deps);
    expect(call.adapterError).toEqual({ code: "bad_request", message: "nope", retryable: false });
    expect(deps.emit).toHaveBeenCalledWith(expect.any(String), "error", { code: "bad_request", message: "nope", retryable: false, othersMessage: TROUBLE_TO_OTHERS });
  });

  it("keeps what the provider's reply said on the recorded error", async () => {
    const call = await returned(scriptedAdapter([
      { kind: "error", code: "http_400", message: "bad request", retryable: false, statusCode: 400, providerCode: "invalid_request_error" },
    ] as AdapterReport[]));
    expect(call.adapterError).toEqual({ code: "http_400", message: "bad request", retryable: false, statusCode: 400, providerCode: "invalid_request_error" });
  });

  it("publishes a re-send notice as a status marker, never as text or reasoning", async () => {
    const deps = makeDeps();
    const before = Date.now();
    const call = await returned(scriptedAdapter([
      { kind: "retry_notice", attempt: 2, of: 3, waitMs: 8_000, reason: "overload" },
    ] as AdapterReport[]), deps);
    expect(deps.publishStreamChunk).toHaveBeenCalledTimes(1);
    const marker = deps.publishStreamChunk.mock.calls[0][1] as { providerRetry: Record<string, unknown> };
    expect(marker).toEqual({ providerRetry: { attempt: 2, of: 3, waitMs: 8_000, reason: "overload", durable: false, retryAt: expect.any(Number) } });
    expect(marker.providerRetry.retryAt as number).toBeGreaterThanOrEqual(before + 8_000);
    expect(call.sawReasoning).toBe(false);
    expect(call.adapterError).toBeNull();
  });

  it("a notice for a repaired request carries what was changed, and an id of its own, onto the marker", async () => {
    const deps = makeDeps();
    const repair = "This model does not take images, so Local Agent X removed 1 image and told the model why, then sent the request again.";
    await returned(scriptedAdapter([
      { kind: "retry_notice", attempt: 2, of: 4, waitMs: 0, reason: "imagesUnsupported", repair },
    ] as AdapterReport[]), deps);
    const marker = deps.publishStreamChunk.mock.calls[0][1] as { providerRetry: Record<string, unknown> };
    expect(marker.providerRetry).toMatchObject({ attempt: 2, of: 4, waitMs: 0, reason: "imagesUnsupported", durable: false, repair });
    expect(marker.providerRetry.repairId).toEqual(expect.any(String));
  });

  it("two repairs in one op get two ids, though both are on attempt 2", async () => {
    const deps = makeDeps();
    const repair = "This model does not take images, so Local Agent X removed 1 image and told the model why, then sent the request again.";
    const notice = { kind: "retry_notice", attempt: 2, of: 4, waitMs: 0, reason: "imagesUnsupported", repair } as AdapterReport;
    await returned(scriptedAdapter([notice]), deps);
    await returned(scriptedAdapter([notice]), deps);
    const ids = deps.publishStreamChunk.mock.calls.map((c) => (c[1] as { providerRetry: { repairId: string } }).providerRetry.repairId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
  });
  it("a stall records `stalled` and aborts the adapter with the idle-stalled reason", async () => {
    const deps = makeDeps();
    let onTimeout: () => void = () => {};
    deps.createIdleWatchdog.mockImplementation(((opts: { onTimeout: () => void }) => {
      onTimeout = opts.onTimeout;
      return { noteActivity: vi.fn(), disarm: vi.fn() };
    }) as never);
    const adapter = scriptedAdapter([]);
    (adapter.runTurn as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      onTimeout();
      return { providerState: {} } as TurnResult;
    });
    const call = await returned(adapter, deps);
    expect(call.adapterError?.code).toBe("stalled");
    expect(adapter.abort).toHaveBeenCalledWith(expect.objectContaining({ message: "idle-stalled" }));
  });

  it("notes activity on every report and disarms the watchdog once the call returns", async () => {
    const deps = makeDeps();
    const watchdog = { noteActivity: vi.fn(), disarm: vi.fn() };
    deps.createIdleWatchdog.mockReturnValue(watchdog);
    await returned(scriptedAdapter([{ kind: "heartbeat" }, { kind: "stream_chunk", body: {} }] as AdapterReport[]), deps);
    expect(watchdog.noteActivity).toHaveBeenCalledTimes(2);
    expect(watchdog.disarm).toHaveBeenCalledTimes(1);
  });
});

// What an adapter says about a reply the user's message stopped
// (cutOffByUser, pinned per provider in adapters/user-cut-off.providers.test.ts)
// reaches the two things that use it: the reasoning goes back to the model, and
// the loop knows the step had not finished (interrupted-work.ts).
describe("runModelCall — a reply the user's message stopped", () => {
  const SESSION = "sess-model-call-cut";
  const stopped = (thinking: string) => scriptedAdapter([], { cutOffByUser: { thinking }, terminalReason: "done" });
  /** Step 0 changed a file, step 1 is the stopped reply, step 2 reads the message. */
  async function runStoppedStep(thinking: string): Promise<Op> {
    const op = freshOp();
    trackOpForSession(op.id, SESSION);
    insertOpTurn({
      opId: op.id,
      turnIdx: 0,
      providerState: { adapterName: "test", adapterVersion: "1", providerPayload: {} },
      toolCallSummary: [{ tool: "edit", argsHash: "h", resultStatus: "ok", durationMs: 1, committing: true }],
      terminalReason: null,
      redirectConsumed: false,
      createdAt: new Date().toISOString(),
    });
    await runModelCall(op, stopped(thinking), { ...input(op), turnIdx: 1 }, 1, makeDeps());
    // The stopped reply ends its step "done", and the waiting message is what
    // keeps the run open: without the stop on record this reads as finished.
    noteReplyEnded(op.id, 1);
    pushInject(SESSION, "quick question");
    drainInjectsIntoTurn(op, 2);
    return op;
  }
  const kinds = (op: Op) => readOpMessages(op.id).map(row => (row.content as { kind?: string }).kind ?? "user");

  afterEach(() => { drainInjects(SESSION); });

  it("with reasoning: hands it back ahead of the message, and the step counts as unfinished", async () => {
    const op = await runStoppedStep("Restore server.js next.");
    expect(kinds(op)).toEqual(["cutoff", "user"]);
    expect(interruptedWorkNote(op, [], () => false)).toBe(INTERRUPTED_WORK_NOTE);
  });

  it("with none: writes no empty reasoning row, and the step still counts as unfinished", async () => {
    const op = await runStoppedStep("");
    expect(kinds(op)).toEqual(["user"]);
    expect(interruptedWorkNote(op, [], () => false)).toBe(INTERRUPTED_WORK_NOTE);
  });

  it("a reply that ran to its end is a finished step when a message follows it", async () => {
    const op = freshOp();
    trackOpForSession(op.id, SESSION);
    await runModelCall(op, scriptedAdapter([], { terminalReason: "done" }), { ...input(op), turnIdx: 1 }, 1, makeDeps());
    noteReplyEnded(op.id, 1);
    pushInject(SESSION, "one more thing");
    drainInjectsIntoTurn(op, 2);
    expect(interruptedWorkNote(op, [], () => true)).toBeNull();
  });
});

describe("runModelCall — outside content a provider-run tool brought into the chat", () => {
  const SESSION = "model-call-provider-ingestion";
  beforeEach(() => clearExternalIngestion(SESSION));
  afterEach(() => clearExternalIngestion(SESSION));

  async function observe(tool: string): Promise<ModelCall> {
    const op = { ...freshOp(), sessionId: SESSION } as Op;
    const adapter = scriptedAdapter([{ kind: "tool_observed", tool, arguments: "{}" }] as AdapterReport[]);
    const outcome = await runModelCall(op, adapter, input(op), 0, makeDeps());
    if (outcome.kind !== "returned") throw new Error("expected a returned model call");
    return outcome.call;
  }

  it("the provider's own web search marks the session as holding outside content", async () => {
    expect(hasExternalIngestion(SESSION)).toBe(false);
    const call = await observe(PROVIDER_SEARCH_TOOL);
    expect(call.observedTools).toEqual([PROVIDER_SEARCH_TOOL]);
    expect(hasExternalIngestion(SESSION)).toBe(true);
    expect(externalSourcesOf(SESSION)).toEqual([PROVIDER_SEARCH_TOOL]);
  });

  it("a provider-run tool that takes in nothing from outside leaves the session clean", async () => {
    const call = await observe("TodoWrite");
    expect(call.observedTools).toEqual(["TodoWrite"]);
    expect(hasExternalIngestion(SESSION)).toBe(false);
  });

  it("a tool that ran through the app is not recorded a second time here", async () => {
    const tool = "mcp__x__y";
    // It does count as outside content: only its having run through the app keeps it off the record here.
    expect(isExternalIngestingTool(tool)).toBe(true);
    const call = await observe(tool);
    expect(call.observedTools).toEqual([tool]);
    expect(hasExternalIngestion(SESSION)).toBe(false);
  });
});

describe("modelCallSignals — what the model call tells decideTurnOutcome", () => {
  const base = (result: Partial<TurnResult>): ModelCall => ({
    result: { providerState: {}, ...result } as TurnResult,
    finalized: [], toolCalls: [], observedTools: [], sawReasoning: false,
    adapterError: null, assistantText: "", modelMs: 0,
  });

  it("maps the model's stop signal and the provider's raw stop reason", () => {
    const ended = modelCallSignals(base({
      modelStop: "ended", terminalReason: "done",
      providerState: { providerPayload: { stopReason: "end_turn" } } as TurnResult["providerState"],
    }));
    expect(ended).toMatchObject({ modelSignaledDone: true, modelWantsToContinue: false, adapterTerminalReason: "done", providerStop: "end_turn" });

    const cont = modelCallSignals(base({ modelStop: "continue" }));
    expect(cont).toMatchObject({ modelSignaledDone: false, modelWantsToContinue: true, adapterTerminalReason: null, providerStop: undefined });
  });

  it("passes the live tool-call array through by reference", () => {
    const call = base({});
    expect(modelCallSignals(call).toolCalls).toBe(call.toolCalls);
  });
});
