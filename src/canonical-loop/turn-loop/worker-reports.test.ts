// A worker's report reaches the chat that started it at the next step of the
// turn that chat is still in (worker-reports.ts), whichever provider it runs on.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpMessageRow } from "../types.js";

const rows: OpMessageRow[] = [];
vi.mock("../store.js", () => ({
  appendOpMessage: vi.fn((row: OpMessageRow) => { rows.push(row); }),
  readOpMessages: vi.fn(() => rows),
}));
vi.mock("../event-emitter.js", () => ({ emit: vi.fn() }));
vi.mock("../../ops/session-bridge.js", () => ({ getSessionForOp: vi.fn(() => "sess-lead") }));

import { deliverWorkerReports, workerReportsText, WORKER_REPORT_MAX_CHARS } from "./worker-reports.js";
import { enqueueCompletion } from "../../agency/completion-queue.js";
import { drainPendingNotifications, pushPendingNotification } from "../../ops/pending-notifications.js";
import { isHarnessRowKind, isMidLoopRow } from "../../harness-rows.js";
import { OP_TYPE } from "../../ops/op-types.js";
import { PROVIDER_IDS } from "../../providers/provider-ids.js";
import type { Op } from "../../ops/types.js";

const SESSION = "sess-lead";
const lead = (provider = "anthropic", type: string = OP_TYPE.chatTurn) =>
  ({ id: "op-lead", type, contextPack: { routing: { preferredProvider: provider } } } as unknown as Op);

function workerEnds(agentId: string, result: string, status: "succeeded" | "failed" = "succeeded") {
  enqueueCompletion(SESSION, { agentId, agentName: "Code worker", status, result, timestamp: Date.now() });
}
const textOf = (row: OpMessageRow) => (row.content as { text: string }).text;

beforeEach(() => {
  rows.length = 0;
  drainPendingNotifications(SESSION);
});

describe("deliverWorkerReports", () => {
  it.each(PROVIDER_IDS)("%s: a step that starts after a worker ended reads its report, as a row the harness wrote", (provider) => {
    rows.push({ messageId: "tr-1", opId: "op-lead", turnIdx: 4, seqInTurn: 0, role: "tool_result", content: { toolCallId: "c", result: "ok" }, createdAt: "" } as OpMessageRow);
    workerEnds("w1", "Wrote src/physics.ts: step(world, dt) and collide(a, b). 14 tests pass.");
    deliverWorkerReports(lead(provider), 4);

    expect(rows).toHaveLength(2);
    const row = rows[1];
    expect(row).toMatchObject({ role: "user", turnIdx: 4, seqInTurn: 1, content: { kind: "completion" } });
    expect(textOf(row)).toContain('Worker "Code worker" (agent_id w1) finished. Its report:\nWrote src/physics.ts');
    expect(textOf(row)).toContain("not typed by the user");
    // Hidden from the transcript and memory, and no new request: the turn's
    // reasoning runs on across it.
    expect(isHarnessRowKind((row.content as { kind: string }).kind)).toBe(true);
    expect(isMidLoopRow(row.content)).toBe(true);
  });

  it("hands each report over once", () => {
    workerEnds("w1", "done");
    deliverWorkerReports(lead(), 1);
    deliverWorkerReports(lead(), 2);
    expect(rows).toHaveLength(1);
  });

  it("writes workers that ended together as one row, a failed one said to have failed", () => {
    workerEnds("w1", "physics is in");
    workerEnds("w2", "npm test: 3 failed in render.test.ts", "failed");
    deliverWorkerReports(lead(), 3);
    expect(rows).toHaveLength(1);
    expect(textOf(rows[0])).toMatch(/\(agent_id w1\) finished\.[\s\S]*\(agent_id w2\) failed\. Its report:\nnpm test: 3 failed/);
  });

  it("writes nothing when no worker has ended", () => {
    deliverWorkerReports(lead(), 1);
    expect(rows).toHaveLength(0);
  });

  it("leaves everything that is not a worker's report for the next turn's prompt", () => {
    pushPendingNotification(SESSION, { opId: "op-bg", status: "completed", summary: "report.pdf written", filesChanged: [], task: "write the report", completedAt: Date.now() });
    workerEnds("w1", "done");
    deliverWorkerReports(lead(), 1);
    expect(rows).toHaveLength(1);
    expect(textOf(rows[0])).not.toContain("report.pdf");
    expect(drainPendingNotifications(SESSION).map((n) => n.opId)).toEqual(["op-bg"]);
  });

  // A background task shares the chat's session, a worker runs on its own, and
  // a spoken turn saves its rows another way: none of them is the lead's turn.
  it.each([OP_TYPE.agentSpawn, OP_TYPE.voiceTurn, "background_task"])("an op of type %s takes no report", (type) => {
    workerEnds("w1", "done");
    deliverWorkerReports(lead("anthropic", type), 1);
    expect(rows).toHaveLength(0);
    expect(drainPendingNotifications(SESSION).map((n) => n.agentId)).toEqual(["w1"]);
  });
});

describe("workerReportsText", () => {
  const note = (summary: string) => ({ opId: "agent-w1", agentId: "w1", status: "completed" as const, summary, filesChanged: [], task: "Code worker", completedAt: 0, subAgent: true });

  it("carries a report whole up to the cap, then says where the rest is", () => {
    const whole = "x".repeat(WORKER_REPORT_MAX_CHARS);
    expect(workerReportsText([note(whole)])).toContain(whole);
    expect(workerReportsText([note(whole)])).not.toContain("cut here");
    const long = workerReportsText([note(`${whole}TAIL`)]);
    expect(long).not.toContain("TAIL");
    expect(long).toContain(`cut here at ${WORKER_REPORT_MAX_CHARS} of ${WORKER_REPORT_MAX_CHARS + 4} characters; agent_output(agent_id="w1") has all of it`);
  });

  it("says so when a worker ended without a report", () => {
    expect(workerReportsText([note("  ")])).toContain("It wrote no report.");
  });

  it("tells the lead to go on, not to stop and announce", () => {
    expect(workerReportsText([note("done")])).toContain("Go on with what you were doing");
  });
});
