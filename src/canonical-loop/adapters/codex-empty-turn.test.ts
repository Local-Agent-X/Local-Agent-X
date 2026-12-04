/**
 * The Codex adapter reports an empty or cut-off turn as it came back and
 * leaves the re-drive to the turn loop: cut-off-turn.ts for a stop at the
 * output limit, empty-turn-termination.ts for a turn with nothing in it. It
 * used to re-run the turn itself, twice, with guidance that was never saved,
 * never charged to the nudge budget and reset every turn, and then raise
 * empty_response — so the turn loop's own handlers never saw a Codex turn.
 */
import { describe, it, expect } from "vitest";
import { CodexAdapter } from "./codex.js";
import type { CodexTransport } from "./codex-transport.js";
import type { TurnInput, AdapterReport } from "../adapter-contract.js";
import { STREAM_CLOSED_STOP } from "../../providers/adapter/types.js";

function makeInput(): TurnInput {
  return { opId: "op-test", turnIdx: 0, messages: [], tools: [] };
}

/** Replays a fixed event list and counts how many times it was streamed. */
function transportYielding(events: Array<Record<string, unknown>>): CodexTransport & { calls: number } {
  const t = {
    calls: 0,
    async *stream() {
      t.calls += 1;
      for (const e of events) yield e;
    },
  };
  return t as unknown as CodexTransport & { calls: number };
}

async function run(events: Array<Record<string, unknown>>) {
  const transport = transportYielding(events);
  const adapter = new CodexAdapter({ transport, model: "gpt-5.5" });
  const reports: AdapterReport[] = [];
  const result = await adapter.runTurn(makeInput(), (r) => reports.push(r));
  const stopReason = (result.providerState.providerPayload as { stopReason?: string }).stopReason;
  return { transport, reports, result, stopReason };
}

describe("CodexAdapter leaves empty and cut-off turns to the turn loop", () => {
  // The transport re-sends the same request (transport-retry.ts invariant 7);
  // the adapter adds no re-run of its own and reports the stop as it came.
  it("a stream that closed with no response is re-sent by the transport, then reported with its stop, not as an error", async () => {
    const { transport, reports, result, stopReason } = await run([{ type: "done", stopReason: STREAM_CLOSED_STOP }]);
    expect(transport.calls).toBe(3);
    expect(reports.some((r) => r.kind === "error")).toBe(false);
    expect(result.terminalReason).toBe("done");
    expect(stopReason).toBe(STREAM_CLOSED_STOP);
  });

  it("a reply cut off at the output limit is streamed once and carries the stop the cut-off re-drive keys on", async () => {
    const { transport, reports, result, stopReason } = await run([{ type: "done", stopReason: "max_output_tokens" }]);
    expect(transport.calls).toBe(1);
    expect(reports.some((r) => r.kind === "error")).toBe(false);
    expect(stopReason).toBe("max_output_tokens");
    expect(result.modelStop).toBe("continue");
  });

  it("a reply ended for content policy is a model_refusal error, not silence", async () => {
    const { reports } = await run([{ type: "done", stopReason: "content_filter" }]);
    expect(reports.some((r) => r.kind === "error" && r.code === "model_refusal")).toBe(true);
  });

  it("tool-call arguments go through the shared repair: a trailing comma still parses", async () => {
    const { reports } = await run([{ type: "tool_call", id: "c1", name: "read", arguments: '{"path":"a.txt",}' }, { type: "done", stopReason: "completed" }]);
    const call = reports.find((r) => r.kind === "tool_call_requested");
    expect(call && call.kind === "tool_call_requested" ? call.call.args : undefined).toEqual({ path: "a.txt" });
  });

  it("a turn with text finishes as done", async () => {
    const { transport, result } = await run([{ type: "text", delta: "hello" }, { type: "done", stopReason: "end_turn" }]);
    expect(transport.calls).toBe(1);
    expect(result.terminalReason).toBe("done");
    expect(result.modelStop).toBe("ended");
  });

  // The Responses API marks every finished response "completed", one that ends
  // in a function call too; the transport maps that to end_turn. Read as the
  // model ending, decide-outcome closed the op after its first call (a GPT turn
  // said "I'll read the brief", read it, and stopped, 2026-11-24).
  it("a narrated tool call the API marked completed waits for its result", async () => {
    const { result, stopReason } = await run([
      { type: "text", delta: "I'll read the attached brief." },
      { type: "tool_call", id: "c1", name: "read", arguments: '{"path":"BRIEF.md"}' },
      { type: "done", stopReason: "end_turn" },
    ]);
    expect(stopReason).toBe("end_turn");
    expect(result.terminalReason).toBeUndefined();
    expect(result.modelStop).toBe("continue");
  });
});
