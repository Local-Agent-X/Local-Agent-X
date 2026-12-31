// An op whose calls were held for the user's yes ends on its own, and the state
// machine calls that succeeded. It is not done: the mail scan of 2026-12-31 had
// all three of its requests held and showed "completed" after 26 seconds. The
// rows here are the dispatcher's own (toolMessage), so what marks a call as
// parked is the record a real run writes.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "lax-parked-calls-"));
const prev = process.env.LAX_DATA_DIR;
process.env.LAX_DATA_DIR = dir;
afterAll(() => {
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

const { appendOpMessage } = await import("./store.js");
const { toolMessage } = await import("../tool-execution/tool-message-carry.js");
const { parkedCallsOf } = await import("./parked-calls.js");
const { resolveTerminalOpStatus } = await import("./checkpoint-stop.js");
const { mapStopReason } = await import("./agent-runner/collect-result.js");
const { awaitCanonicalOp } = await import("./await-op.js");
const { formatAwaitedOpResult } = await import("../ops/tools/op-result-summary.js");
const { opStatusTool } = await import("../ops/tools/op-status.js");
const { writeOp } = await import("../ops/op-store.js");
const { recordCanonicalEvent } = await import("./session-bridge-observer.js");
const { setSessionBroadcaster, trackOpForSession } = await import("../ops/session-bridge.js");
const { drainPendingNotifications } = await import("../ops/pending-notifications.js");
const { cancelIdleNudge } = await import("../ops/idle-nudge.js");
type ToolResult = import("../types.js").ToolResult;
type Op = import("../ops/types.js").Op;

const PARKED = { content: "needs the user's yes", isError: true, status: "blocked", metadata: { layer: "approval", deferredTo: "inbox-1", recovery: "Continue without it." } } as ToolResult;
const REFUSED = { content: "not allowed", isError: true, status: "blocked", metadata: { layer: "tool-policy", recovery: "Do without it." } } as ToolResult;
const OK = { content: "200 OK" } as ToolResult;
const REPORT = "I found nothing I could read. Finished!";

let n = 0;
let opId = "";
beforeEach(() => {
  opId = `op_parked_${++n}`;
  writeOp({
    id: opId, type: "freeform", task: "scan the mail", contextPack: { routing: {} } as Op["contextPack"], lane: "build",
    retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [1] }, ownerId: "local-user", visibility: "private",
    status: "completed", canonical: { state: "succeeded" }, createdAt: new Date().toISOString(), attemptCount: 0,
  } as unknown as Op);
});
afterEach(() => vi.restoreAllMocks());

function ran(calls: Array<[string, Record<string, unknown>, ToolResult]>): void {
  let seq = 0;
  const row = (role: "assistant" | "tool_result", content: unknown) =>
    appendOpMessage({ opId, messageId: `m-${opId}-${seq}`, turnIdx: seq, seqInTurn: 0, role, content, createdAt: new Date(1_700_000_000_000 + seq++).toISOString() } as never);
  for (const [tool, args, result] of calls) {
    const toolCallId = `call-${opId}-${seq}`;
    row("assistant", { text: "", toolCalls: [{ id: toolCallId, name: tool, arguments: JSON.stringify(args) }] });
    // As dispatch-tools.ts records it, from the message the pipeline writes.
    const { content, _status, _block } = toolMessage(toolCallId, result) as unknown as { content: string; _status: string; _block?: unknown };
    row("tool_result", { toolCallId, result: content, status: _status, ..._block ? { block: _block } : {} });
  }
  row("assistant", { text: REPORT });
}
const get = (url: string) => ({ method: "GET", url });

describe("an op that ended with calls waiting for the user's yes", () => {
  it("is partial, and names each call that never ran", () => {
    ran([["http_request", get("https://a.example/1"), PARKED], ["http_request", get("https://a.example/2"), PARKED], ["read", { path: "x" }, OK]]);
    const resolved = resolveTerminalOpStatus(opId, "succeeded");
    expect(resolved).toMatchObject({ status: "partial", stop: null, parked: ["http_request", "http_request"] });
    expect(resolved.partialSummary).toMatch(/^PARTIAL — .*http_request \(2\).*NOT done/);
    expect(resolved.partialSummary).not.toContain("\n");
  });

  it("stays completed when nothing was held, a call was only refused, or the held call was made again and ran", () => {
    ran([["http_request", get("https://a.example/1"), REFUSED], ["http_request", get("https://a.example/2"), PARKED], ["http_request", get("https://a.example/2"), OK]]);
    expect(parkedCallsOf(opId)).toEqual([]);
    expect(resolveTerminalOpStatus(opId, "succeeded")).toMatchObject({ status: "completed", parked: [], partialSummary: null });
  });

  it("a failed or cancelled op keeps its own status", () => {
    ran([["http_request", get("https://a.example/1"), PARKED]]);
    expect(resolveTerminalOpStatus(opId, "failed").status).toBe("failed");
    expect(resolveTerminalOpStatus(opId, "cancelled").status).toBe("cancelled");
  });

  it("is not read as cut short: an agent's run or a scheduled job ended on its own", () => {
    ran([["email_send", { to: "a@example.com" }, PARKED]]);
    expect(mapStopReason(opId, "succeeded", undefined)).toBe("end_turn");
  });

  it("reaches op_wait and op_status as partial, the line first and the report after", async () => {
    ran([["http_request", get("https://a.example/1"), PARKED]]);
    const result = await awaitCanonicalOp(opId, 0);
    expect(result?.status).toBe("partial");
    const waited = formatAwaitedOpResult(opId, result!, 1000);
    expect(waited.isError).toBe(false);
    expect(waited.content.startsWith("PARTIAL")).toBe(true);
    expect(waited.content).toContain(REPORT);
    const status = await opStatusTool.execute({ op_id: opId });
    expect(status.content).toContain("[partial]");
    expect(status.content).toContain("held for the user's approval");
  });

  it("reaches the chat's card and its agent as partial, with the report", () => {
    ran([["http_request", get("https://a.example/1"), PARKED]]);
    const chat = `chat-parked-${n}`;
    trackOpForSession(opId, chat, "scan the mail");
    const sent = vi.fn();
    setSessionBroadcaster(sent);
    recordCanonicalEvent({ opId, type: "state_changed", body: { from: "running", to: "succeeded" }, seq: 1, ts: new Date().toISOString() } as never);
    expect(sent).toHaveBeenCalledWith(chat, expect.objectContaining({ type: "bg_op_completed", status: "partial" }));
    const [note] = drainPendingNotifications(chat);
    expect(note.status).toBe("partial");
    expect(note.summary).toMatch(/^PARTIAL/);
    expect(note.summary).toContain(REPORT);
    cancelIdleNudge(chat);
  });
});
