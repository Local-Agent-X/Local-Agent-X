// A chat that spawned workers is woken when the last of them ends, once, with
// all of them in the report. Before, the results waited for the user's next
// message: four workers finished and the chat that promised to review their
// branches sat idle until the user asked what was happening (2026-12-11).
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const { woken, noted, told } = vi.hoisted(() => ({
  woken: [] as Array<{ sessionId: string; opId: string; status: string; askedByAgent?: boolean }>,
  noted: [] as Array<{ sessionId: string; opId: string }>,
  /** What each ended run was called to the chat, woken now or noted for later. */
  told: [] as Array<{ via: "wake" | "note"; sessionId: string; opId: string; status: string; task: string }>,
}));
vi.mock("../agents/run-trace.js", () => ({ appendTraceEvent: vi.fn() }));
vi.mock("../ops/op-report-wake.js", () => ({
  wakeChatForEndedOp: (sessionId: string, op: { opId: string; task: string; status: string; askedByAgent?: boolean }) => {
    told.push({ via: "wake", sessionId, opId: op.opId, status: op.status, task: op.task });
    woken.push({ sessionId, opId: op.opId, status: op.status, ...(op.askedByAgent ? { askedByAgent: true } : {}) });
  },
  noteEndedOp: (sessionId: string, op: { opId: string; task: string; status: string }) => {
    told.push({ via: "note", sessionId, opId: op.opId, status: op.status, task: op.task });
    noted.push({ sessionId, opId: op.opId });
  },
}));
vi.mock("./completion-queue.js", () => ({ enqueueCompletion: vi.fn() }));

import { Handler } from "./handler.js";
import { chatHasOtherWorkersRunning } from "./handler-completion.js";
import type { FieldAgent } from "./handler-types.js";
import { checkEgressTaint, clearSessionTaint, recordSensitiveRead } from "../data-lineage/index.js";
import { clearExternalIngestion, hasExternalIngestion, recordExternalIngestion } from "../data-lineage/external.js";
import { clearTaskArtifacts, isTaskArtifact, recordTaskArtifact } from "../data-lineage/task-artifacts.js";
import { _resetCommandNumbersForTests, commandPrinted, recordCommandNumbers } from "../data-lineage/command-numbers.js";

const CHAT = "chat-team";
const settle = () => new Promise((r) => setTimeout(r, 0)).then(() => new Promise((r) => setTimeout(r, 0)));

beforeEach(() => { Handler.resetInstance(); woken.length = 0; noted.length = 0; told.length = 0; });
afterEach(() => Handler.resetInstance());

describe("the chat that spawned workers hears when they are done", () => {
  it("holds the wake while a sibling runs, then wakes once when the last one ends", async () => {
    const h = Handler.getInstance();
    const a = h.attachExternalRun({ name: "scoreboard", role: "coder", task: "a", parentSessionId: CHAT }).agentId;
    const b = h.attachExternalRun({ name: "task set", role: "coder", task: "b", parentSessionId: CHAT }).agentId;
    h.finalizeExternalRun(a, { result: "done a", success: true });
    await settle();
    expect(woken).toHaveLength(0);
    expect(noted).toEqual([{ sessionId: CHAT, opId: `agent-${a}` }]);
    h.finalizeExternalRun(b, { result: "b broke", success: false });
    await settle();
    expect(woken).toEqual([{ sessionId: CHAT, opId: `agent-${b}`, status: "failed" }]);
  });

  // The wake decides by it whether a clean finish needs the chat's agent
  // (ops/op-report-wake.ts needsTheAgent).
  it("names a run the chat's own agent started as asked for by the agent, and no other", async () => {
    const h = Handler.getInstance();
    const asked = h.attachExternalRun({ name: "Reviewer", role: "review", task: "read the change", parentSessionId: CHAT, reportsToSpawner: true }).agentId;
    h.finalizeExternalRun(asked, { result: "changes needed", success: true });
    await settle();
    const own = h.attachExternalRun({ name: "Bob", role: "assistant", task: "check the inbox", parentSessionId: CHAT }).agentId;
    h.finalizeExternalRun(own, { result: "done", success: true });
    await settle();
    expect(woken).toEqual([
      { sessionId: CHAT, opId: `agent-${asked}`, status: "completed", askedByAgent: true },
      { sessionId: CHAT, opId: `agent-${own}`, status: "completed" },
    ]);
  });

  it("an orchestrator's worker never wakes the chat and never holds its wake", async () => {
    const h = Handler.getInstance();
    const chunk = h.attachExternalRun({ name: "chunk", role: "coder", task: "c", parentSessionId: CHAT, parentAgentId: "op-build" }).agentId;
    const solo = h.attachExternalRun({ name: "solo", role: "coder", task: "s", parentSessionId: CHAT }).agentId;
    h.finalizeExternalRun(solo, { result: "ok", success: true });
    await settle();
    expect(woken.map((w) => w.opId)).toEqual([`agent-${solo}`]);
    h.finalizeExternalRun(chunk, { result: "ok", success: true });
    await settle();
    expect(woken.map((w) => w.opId)).toEqual([`agent-${solo}`]);
    expect(noted).toHaveLength(0);
  });

  it("the open-steps gate's probe: a chat has workers running until its last one ends", () => {
    const h = Handler.getInstance();
    const a = h.attachExternalRun({ name: "w", role: "coder", task: "a", parentSessionId: CHAT }).agentId;
    h.attachExternalRun({ name: "o", role: "orchestrator", task: "c", parentSessionId: "chat-other" });
    expect(h.hasRunningWorkersFor(CHAT)).toBe(true);
    expect(h.hasRunningWorkersFor("chat-none")).toBe(false);
    h.finalizeExternalRun(a, { result: "done", success: true });
    expect(h.hasRunningWorkersFor(CHAT)).toBe(false);
  });

  it("only runs of the same chat count as siblings", () => {
    const run = (id: string, parentSessionId: string | undefined, status: FieldAgent["status"]) => ({ id, parentSessionId, status }) as FieldAgent;
    const done = run("x", CHAT, "succeeded");
    expect(chatHasOtherWorkersRunning([done, run("y", "other-chat", "working")], done)).toBe(false);
    expect(chatHasOtherWorkersRunning([done, run("y", CHAT, "failed")], done)).toBe(false);
    expect(chatHasOtherWorkersRunning([done, run("y", CHAT, "working")], done)).toBe(true);
    expect(chatHasOtherWorkersRunning([done, run("y", CHAT, "waiting")], run("x", undefined, "succeeded"))).toBe(false);
  });
});

// "Code worker finished" says nothing of which job, to a chat that has several.
describe("the chat hears which job a finished worker was doing", () => {
  const spawn = (task: string) =>
    Handler.getInstance().attachExternalRun({ name: "Code worker", role: "coder", task, parentSessionId: CHAT }).agentId;
  const finish = async (id: string, success = true) => {
    Handler.getInstance().finalizeExternalRun(id, { result: success ? "done" : "it broke", success });
    await settle();
  };

  it("names each of two same-named workers by its own job, one after the other", async () => {
    const overlap = spawn("Fix the slot overlap in the calendar");
    await finish(overlap);
    const invoices = spawn("Export the invoices as CSV");
    await finish(invoices);
    expect(told).toEqual([
      { via: "wake", sessionId: CHAT, opId: `agent-${overlap}`, status: "completed", task: expect.stringContaining("slot overlap") },
      { via: "wake", sessionId: CHAT, opId: `agent-${invoices}`, status: "completed", task: expect.stringContaining("invoices as CSV") },
    ]);
  });

  it("names a failed worker's job", async () => {
    const id = spawn("Fix the slot overlap in the calendar");
    await finish(id, false);
    expect(told).toEqual([
      { via: "wake", sessionId: CHAT, opId: `agent-${id}`, status: "failed", task: expect.stringContaining("slot overlap") },
    ]);
  });

  it("names the jobs of workers that end while another still runs, finished or failed", async () => {
    const overlap = spawn("Fix the slot overlap in the calendar");
    const invoices = spawn("Export the invoices as CSV");
    const login = spawn("Add a sign-out button");
    await finish(overlap);
    await finish(invoices, false);
    await finish(login);
    expect(told).toEqual([
      { via: "note", sessionId: CHAT, opId: `agent-${overlap}`, status: "completed", task: expect.stringContaining("slot overlap") },
      { via: "note", sessionId: CHAT, opId: `agent-${invoices}`, status: "failed", task: expect.stringContaining("invoices as CSV") },
      { via: "wake", sessionId: CHAT, opId: `agent-${login}`, status: "completed", task: expect.stringContaining("sign-out button") },
    ]);
  });

  it("falls back to the worker's name when it was given no task text", async () => {
    const id = spawn("");
    await finish(id);
    expect(told).toEqual([{ via: "wake", sessionId: CHAT, opId: `agent-${id}`, status: "completed", task: "Code worker" }]);
  });
});

// The worker's answer lands in the chat, so what the app knows about the
// worker's session has to land there with it.
describe("the chat holds what a finished worker's session held", () => {
  let id: string;
  let worker: string;
  const finish = () => Handler.getInstance().finalizeExternalRun(id, { result: "done", success: true });
  const forget = () => {
    for (const s of [CHAT, worker]) { clearSessionTaint(s); clearExternalIngestion(s); clearTaskArtifacts(s); }
    _resetCommandNumbersForTests();
  };

  beforeEach(() => {
    id = Handler.getInstance().attachExternalRun({ name: "Code worker", role: "coder", task: "measure it", parentSessionId: CHAT }).agentId;
    worker = `agent-${id}`;
    forget();
  });
  // The wake is sent after the finish returns: let it land in this case's records.
  afterEach(async () => { await settle(); forget(); });

  it("the numbers its commands printed, so the figures check knows they were computed", () => {
    recordCommandNumbers(worker, "Tests  48,213 passed\nmean latency 37.9164 ms");
    expect(commandPrinted(CHAT, "48,213")).toBe(false);
    expect(commandPrinted(CHAT, "37.92 ms")).toBe(false);
    finish();
    expect(commandPrinted(CHAT, "48,213")).toBe(true);
    expect(commandPrinted(CHAT, "37.92 ms")).toBe(true);
    expect(commandPrinted(CHAT, "48,214")).toBe(false);
  });

  it("the mark that it read outside content", () => {
    recordExternalIngestion(worker);
    expect(hasExternalIngestion(CHAT)).toBe(false);
    finish();
    expect(hasExternalIngestion(CHAT)).toBe(true);
  });

  it("the files it created", () => {
    recordTaskArtifact(worker, "worker-made-report.md");
    expect(isTaskArtifact(CHAT, "worker-made-report.md")).toBe(false);
    finish();
    expect(isTaskArtifact(CHAT, "worker-made-report.md")).toBe(true);
    expect(isTaskArtifact(CHAT, "never-made-report.md")).toBe(false);
  });

  it("the taint of a sensitive file it read", () => {
    recordSensitiveRead(worker, "sensitive_file", "/home/u/.ssh/id_rsa", "ssh private key bytes here");
    expect(checkEgressTaint(CHAT).blocked).toBe(false);
    finish();
    expect(checkEgressTaint(CHAT).blocked).toBe(true);
  });
});
