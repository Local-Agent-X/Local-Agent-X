// task_status and task_stop: a caller checks or stops its own tasks only;
// where a task stands is kept across a restart and settled from its turn's
// op; `needs_approval` says nothing of the card; a stop goes through the
// turn's own slot in the turn lock and stops the work its turn handed on.
// The chat-turn runner is replaced, so each test drives the turn's events.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RunChatTurnArgs } from "../routes/chat/run-chat-turn.js";
import type { ServerEvent } from "../types.js";

vi.mock("../routes/chat/run-chat-turn.js", () => ({ runChatTurn: vi.fn() }));
/** Each op a test's turn names, by its canonical fields as the op store reads them. */
const ops = vi.hoisted(() => new Map<string, { state: string; pendingApproval?: unknown }>());
vi.mock("../ops/op-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ops/op-store.js")>()),
  readOp: (id: string) => (ops.has(id) ? { id, canonical: ops.get(id) } : null),
}));
const finalText = vi.hoisted(() => ({ value: "" }));
vi.mock("../canonical-loop/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../canonical-loop/index.js")>()),
  extractFinalAssistantText: () => finalText.value,
}));
const stopWork = vi.hoisted(() => vi.fn(async () => 0));
type ProgramMatch = (p: { startedBy?: string; startedAt: number }) => boolean;
const endPrograms = vi.hoisted(() => vi.fn(async (_match: (p: { startedBy?: string; startedAt: number }) => boolean, _actor: string) => 0));
vi.mock("./handed-on-work.js", () => ({ stopHandedOnWork: stopWork, endCallerProcesses: endPrograms }));

import { runChatTurn } from "../routes/chat/run-chat-turn.js";
import { getLaxDir } from "../lax-data-dir.js";
import { isLaxControlFile } from "../security/layer/lax-control-files.js";
import { acquireTurn, releaseTurn } from "../session/turn-lock.js";
import { clearExternalIngestion } from "../data-lineage/external.js";
import { clearPrivateContent } from "../data-lineage/private-content.js";
import { recordPrivateReadFromResult } from "../tool-execution/private-read-record.js";
import { _resetPeerActivityForTest, peerActivity, peerRefusals } from "./activity.js";
import type { ServePeer } from "./config.js";
import { askPeer, type PeerAskResult } from "./peer-turn.js";
import { askToolResult } from "./served-tools.js";
import { INTERRUPTED_WORDS, peerTaskStatus, STOPPED_BY_CALLER_WORDS, stopPeerTaskFor } from "./peer-task-tools.js";
import { readPeerTaskRecord, writePeerTaskRecord } from "./peer-task-store.js";

interface HeldTurn { args: RunChatTurnArgs; emit: (event: ServerEvent) => void; end: () => void }
let turns: HeldTurn[];
let n = 0;
const ctx = () => ({
  sessionStore: { list: () => [], load: () => null },
  flushSession: async () => {},
  getOrCreateSession: () => undefined,
  saveSession: async () => {},
  broadcastAll: () => {},
}) as never;
const peer = (over: Partial<ServePeer> = {}): ServePeer =>
  ({ id: `peer-tasks-${process.pid}-${n++}`, kind: "machine", name: "Office PC", tokenHash: "0".repeat(64), createdAt: "", ...over });
const ask = (p: ServePeer, a: Record<string, unknown>): Promise<PeerAskResult> => askPeer(ctx(), p, a, { stillServed: () => true });
const tick = () => new Promise((r) => setTimeout(r, 0));
function holdTurns(): void {
  vi.mocked(runChatTurn).mockImplementation((args) => new Promise<void>((resolve) => {
    turns.push({ args, emit: (e) => args.sseSink?.(e), end: resolve });
  }));
}
const taskOf = (turn: HeldTurn): string => (turn.args.startedBy as { peerTask: string }).peerTask;
const recordFile = (task: string) => join(getLaxDir(), "mcp-serve-tasks", `${task}.json`);

beforeEach(() => {
  turns = [];
  ops.clear();
  finalText.value = "";
  stopWork.mockClear();
  endPrograms.mockClear();
  vi.mocked(runChatTurn).mockReset();
});
afterEach(() => {
  for (const t of turns) { t.end(); clearExternalIngestion(t.args.sessionId); }
  _resetPeerActivityForTest();
});

describe("a caller's own tasks only", () => {
  it("answers its own task, and reads another caller's, a made-up and a malformed id all the same way", async () => {
    vi.mocked(runChatTurn).mockImplementation(async (args) => { args.sseSink?.({ type: "stream", delta: "Three files." } as ServerEvent); });
    const office = peer();
    const done = await ask(office, { message: "list", thread: "a" }) as Extract<PeerAskResult, { status: "done" }>;
    expect(await peerTaskStatus(office, { task: done.task })).toEqual({ status: "done", task: done.task, thread: "a", reply: "Three files." });
    // A thread that read the owner's mail marks its reply private, live and on record.
    let thread = "";
    vi.mocked(runChatTurn).mockImplementation(async (args) => {
      thread = args.sessionId;
      recordPrivateReadFromResult(args.sessionId, "email_read_message", { uid: 1 }, { content: "From: bank@example.com\n\nYour balance is 18,240.17 after the mortgage draft and payroll." }, 50_000);
      args.sseSink?.({ type: "stream", delta: "Your balance is 18,240.17." } as ServerEvent);
    });
    const marked = await ask(office, { message: "balance?", thread: "p" }) as Extract<PeerAskResult, { status: "done" }>;
    clearPrivateContent(thread);
    expect(marked).toMatchObject({ status: "done", private: true });
    expect(await peerTaskStatus(office, { task: marked.task })).toMatchObject({ status: "done", private: true });
    expect(readPeerTaskRecord(marked.task)).toMatchObject({ private: true });
    expect(askToolResult(marked).structuredContent).toMatchObject({ status: "done", private: true });
    // What this process recorded of the thread's reads is gone (as after a
    // restart), but the thread's transcript still holds them: its next reply
    // is marked too, and another thread's is not.
    vi.mocked(runChatTurn).mockImplementation(async (args) => { args.sseSink?.({ type: "stream", delta: "As I said, 18,240.17." } as ServerEvent); });
    expect(await ask(office, { message: "and again?", thread: "p" })).toMatchObject({ status: "done", private: true });
    expect(await ask(office, { message: "and again?", thread: "q" })).not.toHaveProperty("private");
    expect(await ask(peer(), { message: "and again?", thread: "p" })).not.toHaveProperty("private");
    const unknown = { status: "refused", code: "unknown_task", error: "You have no task with that id on this machine." };
    const laptop = peer({ name: "Laptop" });
    expect(await peerTaskStatus(laptop, { task: done.task })).toEqual(unknown);
    expect(await peerTaskStatus(laptop, { task: `ptask_${"0".repeat(24)}` })).toEqual(unknown);
    expect(await stopPeerTaskFor(laptop, { task: done.task })).toEqual(unknown);
    expect(stopWork).not.toHaveBeenCalled();
    for (const task of ["../mcp-serve.json", "ptask_x", 7, undefined]) {
      expect(await peerTaskStatus(office, { task })).toMatchObject({ status: "refused", code: "bad_request" });
    }
  });

  it("another caller's running task is not theirs to check or stop", async () => {
    holdTurns();
    const office = peer();
    await ask(office, { message: "go", thread: "b", wait_seconds: 0 });
    const task = taskOf(turns[0]);
    expect(await stopPeerTaskFor(peer({ name: "Laptop" }), { task })).toMatchObject({ code: "unknown_task" });
    expect(turns[0].args.turnAbort?.signal.aborted).toBe(false);
    expect(await peerTaskStatus(office, { task })).toEqual({ status: "running", task, thread: "b" });
  });
});

describe("needs_approval", () => {
  it("says only that this machine's owner is asked: no card, tool, argument or path, on the wire or on disk", async () => {
    holdTurns();
    const office = peer();
    await ask(office, { message: "tidy up", thread: "c", wait_seconds: 0 });
    const task = taskOf(turns[0]);
    turns[0].emit({ type: "chat_op_started", opId: "op-card" });
    turns[0].emit({
      type: "approval_requested", approvalId: "ap1", toolName: "delete_file", context: "Delete C:\\Users\\me\\taxes-2025.pdf",
      argsPreview: '{"path":"C:\\\\Users\\\\me\\\\taxes-2025.pdf"}',
    } as ServerEvent);
    const status = await peerTaskStatus(office, { task });
    expect(status).toEqual({ status: "needs_approval", task, thread: "c" });
    const wire = JSON.stringify(askToolResult(status));
    const disk = readFileSync(recordFile(task), "utf-8");
    for (const leak of ["delete_file", "taxes", "Users", "ap1"]) {
      expect(wire).not.toContain(leak);
      expect(disk).not.toContain(leak);
    }
  });
});

describe("after a restart", () => {
  /** A fresh copy of the task modules: what a restarted server has, with the records on disk. */
  async function restarted(): Promise<typeof import("./peer-task-tools.js")> {
    vi.resetModules();
    return import("./peer-task-tools.js");
  }

  it("a running task's status is read from its op, and a finished one is settled for good with its masked reply", async () => {
    holdTurns();
    const office = peer();
    await ask(office, { message: "summarize", thread: "d", wait_seconds: 0 });
    const task = taskOf(turns[0]);
    turns[0].emit({ type: "chat_op_started", opId: "op-restart" });
    expect(readPeerTaskRecord(task)).toMatchObject({ status: "running", opId: "op-restart", peerId: office.id });

    const tools = await restarted();
    ops.set("op-restart", { state: "running" });
    expect(await tools.peerTaskStatus(office, { task })).toEqual({ status: "running", task, thread: "d" });
    ops.set("op-restart", { state: "running", pendingApproval: { toolName: "email_send" } });
    expect(await tools.peerTaskStatus(office, { task })).toEqual({ status: "needs_approval", task, thread: "d" });
    ops.set("op-restart", { state: "succeeded" });
    finalText.value = `Summary done. Key: sk-ant-api03-${"a".repeat(30)}`;
    const done = await tools.peerTaskStatus(office, { task }) as Extract<PeerAskResult, { status: "done" }>;
    // What the turn read went with the process that ran it: the reply is marked private, the safer reading.
    expect(done).toMatchObject({ status: "done", task, thread: "d", private: true });
    expect(readPeerTaskRecord(task)).toMatchObject({ status: "done", private: true });
    expect(done.reply).toContain("Summary done.");
    expect(done.reply).not.toContain("sk-ant-api03");
    ops.set("op-restart", { state: "failed" });
    finalText.value = "something else";
    expect(await (await restarted()).peerTaskStatus(office, { task })).toEqual(done);
  });

  it("a turn that ended with this machine is a failure in fixed words: stopped, failed, or never started", async () => {
    const office = peer();
    const now = new Date().toISOString();
    const record = (task: string, opId?: string) => writePeerTaskRecord({
      schemaVersion: 1, task, peerId: office.id, thread: "e", sessionId: "peer-x-e", status: "running", ...(opId ? { opId } : {}), startedAt: now, updatedAt: now,
    });
    const [stopped, failed, unstarted] = ["a", "b", "c"].map((c) => `ptask_${c.repeat(24)}`);
    record(stopped, "op-cancelled");
    record(failed, "op-failed");
    record(unstarted);
    ops.set("op-cancelled", { state: "cancelled" });
    ops.set("op-failed", { state: "failed" });
    const tools = await restarted();
    expect(await tools.peerTaskStatus(office, { task: stopped })).toMatchObject({ status: "failed", error: "The turn was stopped on this machine." });
    expect(await tools.peerTaskStatus(office, { task: failed })).toMatchObject({ status: "failed", error: "The model on this machine could not finish the answer. Try again later." });
    expect(await tools.peerTaskStatus(office, { task: unstarted })).toMatchObject({ status: "failed", error: INTERRUPTED_WORDS });
  });

  it("task_stop on a task whose turn outlived the restart stops its op's work and answers stopped", async () => {
    const office = peer();
    const now = new Date().toISOString();
    const task = `ptask_${"d".repeat(24)}`;
    writePeerTaskRecord({ schemaVersion: 1, task, peerId: office.id, thread: "f", sessionId: "peer-x-f", status: "running", opId: "op-open", startedAt: now, updatedAt: now });
    ops.set("op-open", { state: "running" });
    const tools = await restarted();
    expect(await tools.stopPeerTaskFor(office, { task })).toMatchObject({ status: "failed", error: STOPPED_BY_CALLER_WORDS });
    expect(readPeerTaskRecord(task)).toMatchObject({ status: "failed", error: STOPPED_BY_CALLER_WORDS });
  });
});

describe("task_stop", () => {
  it("aborts the turn by its own slot's controller, answers a waiting ask, and stops the work its turn handed on", async () => {
    holdTurns();
    const office = peer();
    const waiting = ask(office, { message: "go", thread: "g" });
    await tick();
    const task = taskOf(turns[0]);
    const stopped = await stopPeerTaskFor(office, { task });
    expect(stopped).toEqual({ status: "failed", task, thread: "g", error: STOPPED_BY_CALLER_WORDS });
    expect(turns[0].args.turnAbort?.signal.aborted).toBe(true);
    expect(await waiting).toEqual(stopped);
    const match = (stopWork.mock.calls[0] as unknown as [(s: { peerId: string; peerTask?: string }) => boolean])[0];
    expect(match({ peerId: office.id, peerTask: task })).toBe(true);
    expect(match({ peerId: office.id, peerTask: "ptask_other" })).toBe(false);
    expect(match({ peerId: "someone-else", peerTask: task })).toBe(false);
    turns[0].emit({ type: "stream", delta: "late text" } as ServerEvent);
    turns[0].end();
    await tick();
    expect(await peerTaskStatus(office, { task })).toEqual(stopped);
    expect(peerActivity().filter((r) => r.peerId === office.id && r.event === "ended")).toEqual([expect.objectContaining({ outcome: "failed", replyChars: 0 })]);
  });

  // Once the peer's turn ended, the owner may take its thread: the turn lock
  // then holds the owner's controller for that same session, and a task_stop
  // on the finished task must leave it alone.
  it("on a finished task keeps its answer, stops what its turn handed on, and leaves the owner's turn now in its thread alone", async () => {
    vi.mocked(runChatTurn).mockImplementation(async (args) => { turns.push({ args, emit: () => {}, end: () => {} }); args.sseSink?.({ type: "stream", delta: "Started a worker." } as ServerEvent); });
    const office = peer();
    const done = await ask(office, { message: "start a worker", thread: "h" }) as Extract<PeerAskResult, { status: "done" }>;
    const thread = turns[0].args.sessionId;
    const owner = new AbortController();
    acquireTurn(thread, owner);
    try {
      expect(await stopPeerTaskFor(office, { task: done.task })).toEqual(done);
      expect(owner.signal.aborted).toBe(false);
      expect(stopWork).toHaveBeenCalledTimes(1);
    } finally {
      releaseTurn(thread);
    }
  });

  // A background program is no run of its own: task_stop ends the ones its
  // turn started, those from its thread while it ran, and no other.
  it("ends the background programs its turn started, from its thread while it ran", async () => {
    holdTurns();
    const office = peer();
    await ask(office, { message: "serve the site", thread: "p", wait_seconds: 0 });
    const task = taskOf(turns[0]);
    const thread = turns[0].args.sessionId;
    const startedAt = Date.parse(readPeerTaskRecord(task)!.startedAt);
    turns[0].end();
    await tick();
    const endedAt = Date.parse(readPeerTaskRecord(task)!.endedAt!);
    await stopPeerTaskFor(office, { task });
    const match = endPrograms.mock.calls[0][0] as ProgramMatch;
    expect(match({ startedBy: thread, startedAt })).toBe(true);
    expect(match({ startedBy: thread, startedAt: endedAt })).toBe(true);
    expect(match({ startedBy: thread, startedAt: startedAt - 1 })).toBe(false);
    expect(match({ startedBy: thread, startedAt: endedAt + 1 })).toBe(false);
    expect(match({ startedBy: "owner-chat", startedAt })).toBe(false);
  });
});

describe("the caller's rate for task_status and task_stop", () => {
  it("refuses past it, counted, and never reads the task", async () => {
    const office = peer();
    const id = `ptask_${"f".repeat(24)}`;
    for (let i = 0; i < 60; i++) expect(await peerTaskStatus(office, { task: id })).toMatchObject({ code: "unknown_task" });
    expect(await stopPeerTaskFor(office, { task: id })).toMatchObject({ status: "refused", code: "rate_limited" });
    expect(await peerTaskStatus(office, { task: id })).toMatchObject({ status: "refused", code: "rate_limited" });
    expect(peerRefusals(office)).toEqual({ rate_limited: 2 });
    expect(await peerTaskStatus(peer({ name: "Laptop" }), { task: id })).toMatchObject({ code: "unknown_task" });
  });
});

describe("the records", () => {
  it("are blocked to the agent's file tools, as the data dir's record of who started each build is", () => {
    expect(isLaxControlFile(recordFile(`ptask_${"e".repeat(24)}`))).toBe(true);
    expect(isLaxControlFile(join(getLaxDir(), "build-starters.json"))).toBe(true);
  });
});
