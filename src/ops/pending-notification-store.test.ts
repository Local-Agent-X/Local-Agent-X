// A result waiting for its chat is not lost to a restart. A "restart" here is
// the queue module loaded afresh over the same data dir.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import type { PendingNotification } from "./pending-notifications.js";

const queueFile = (): string => join(getLaxDir(), "pending-notifications.json");

async function restarted() {
  vi.resetModules();
  return import("./pending-notifications.js");
}

const report = (agentId: string, over: Partial<PendingNotification> = {}): PendingNotification => ({
  opId: `agent-${agentId}`, status: "completed", summary: `verdict: held (${agentId})`, filesChanged: [],
  task: `skeptic ${agentId}`, completedAt: Date.now(), subAgent: true, agentId, ...over,
});

describe("pending notifications outlive the process", () => {
  beforeEach(() => { rmSync(queueFile(), { force: true }); });

  it("a worker's report a chat has not read yet reaches it after a restart, and after a second one", async () => {
    const before = await restarted();
    before.pushPendingNotification("chat-orchestrator", report("field-agent-1"));
    before.pushPendingNotification("chat-orchestrator", report("field-agent-2", { status: "failed", summary: "runtime_reconstruction" }));
    before.pushPendingNotification("chat-other", report("field-agent-9"));

    await restarted();
    const after = await restarted();
    expect(after.hasPendingNotification("chat-orchestrator", "agent-field-agent-1")).toBe(true);
    const read = after.drainPendingNotifications("chat-orchestrator");
    expect(read.map((n) => [n.agentId, n.status, n.summary])).toEqual([
      ["field-agent-1", "completed", "verdict: held (field-agent-1)"],
      ["field-agent-2", "failed", "runtime_reconstruction"],
    ]);
    expect(after.drainPendingNotifications("chat-other").map((n) => n.agentId)).toEqual(["field-agent-9"]);
  });

  // A turn reads its results as it starts and records them as it ends, which
  // for an orchestrator can be half an hour later.
  it("a restart in the middle of the turn that read a result hands it to the next turn", async () => {
    const before = await restarted();
    before.pushPendingNotification("chat-a", report("w1"));
    const read = before.drainPendingNotifications("chat-a");
    expect(read.map((n) => n.agentId)).toEqual(["w1"]);
    expect(read[0]).not.toHaveProperty("handed");

    const after = await restarted();
    expect(after.drainPendingNotifications("chat-a").map((n) => [n.agentId, n.summary])).toEqual([["w1", "verdict: held (w1)"]]);
  });

  it("one the turn has recorded is gone for good, once the conversation holding it is saved", async () => {
    const run = await restarted();
    run.pushPendingNotification("chat-a", report("w1"));
    run.pushPendingNotification("chat-a", report("w2"));
    // The save has not landed when the app stops: a restart still hands both on.
    run.settleWhenSaved("chat-a", run.drainPendingNotifications("chat-a"), new Promise<void>(() => {}));
    const again = await restarted();
    const reread = again.drainPendingNotifications("chat-a");
    expect(reread).toHaveLength(2);

    again.settleWhenSaved("chat-a", reread, Promise.resolve());
    await new Promise((r) => setTimeout(r, 0));
    expect((await restarted()).drainPendingNotifications("chat-a")).toEqual([]);
  });

  it("a save that fails settles nothing", async () => {
    const run = await restarted();
    run.pushPendingNotification("chat-a", report("w1"));
    run.settleWhenSaved("chat-a", run.drainPendingNotifications("chat-a"), Promise.reject(new Error("disk full")));
    await new Promise((r) => setTimeout(r, 0));
    expect((await restarted()).drainPendingNotifications("chat-a").map((n) => n.agentId)).toEqual(["w1"]);
  });

  it("while its turn runs, a handed result is not handed again, announced, nor counted as waiting", async () => {
    const run = await restarted();
    run.pushPendingNotification("chat-a", report("w1"));
    run.pushPendingNotification("chat-a", { ...report("bg"), subAgent: undefined, agentId: undefined, opId: "op-bg" });
    expect(run.drainPendingNotifications("chat-a")).toHaveLength(2);

    expect(run.drainPendingNotifications("chat-a")).toEqual([]);
    expect(run.takeWorkerReports("chat-a")).toEqual([]);
    expect(run.markSurfacedViaNudge("chat-a")).toEqual([]);
    expect(run.hasPendingNotification("chat-a", "op-bg")).toBe(false);
    // What arrives during the turn is still read by it, and settles on its own.
    run.pushPendingNotification("chat-a", report("w2"));
    expect(run.takeWorkerReports("chat-a").map((n) => n.agentId)).toEqual(["w2"]);
    expect((await restarted()).drainPendingNotifications("chat-a").map((n) => n.opId)).toEqual(["agent-w1", "op-bg"]);
  });

  it("what a turn has read is not handed to it again after a restart", async () => {
    const before = await restarted();
    before.pushPendingNotification("chat-a", report("w1"));
    before.pushPendingNotification("chat-a", { ...report("bg"), subAgent: undefined, agentId: undefined, opId: "op-bg" });
    expect(before.takeWorkerReports("chat-a").map((n) => n.agentId)).toEqual(["w1"]);

    const mid = await restarted();
    expect(mid.takeWorkerReports("chat-a")).toEqual([]);
    const read = mid.drainPendingNotifications("chat-a");
    expect(read.map((n) => n.opId)).toEqual(["op-bg"]);
    mid.settlePendingNotifications("chat-a", read);
    expect((await restarted()).drainPendingNotifications("chat-a")).toEqual([]);
  });

  it("a heads-up already given stays marked as given", async () => {
    const before = await restarted();
    before.pushPendingNotification("chat-a", { ...report("bg"), subAgent: undefined, agentId: undefined, opId: "op-bg" });
    expect(before.markSurfacedViaNudge("chat-a")).toHaveLength(1);
    const after = await restarted();
    expect(after.markSurfacedViaNudge("chat-a")).toEqual([]);
    expect(after.drainPendingNotifications("chat-a")[0].surfacedViaNudge).toBe(true);
  });

  it("one older than a day is not carried over", async () => {
    const before = await restarted();
    before.pushPendingNotification("chat-a", report("old", { completedAt: Date.now() - 25 * 60 * 60 * 1000 }));
    before.pushPendingNotification("chat-a", report("new"));
    expect((await restarted()).drainPendingNotifications("chat-a").map((n) => n.agentId)).toEqual(["new"]);
  });

  it.each([
    ["text that is not JSON", "{not json"],
    ["a list in place of the queues", "[1, 2]"],
    ["entries that are not notifications", JSON.stringify({ "chat-a": [{ opId: 7 }, "x", null, { opId: "op", status: "done", summary: "", task: "", completedAt: 1, filesChanged: [] }] })],
  ])("a file holding %s reads as nothing waiting, and the queue works on", async (_what, content) => {
    writeFileSync(queueFile(), content, "utf-8");
    const run = await restarted();
    expect(run.drainPendingNotifications("chat-a")).toEqual([]);
    run.pushPendingNotification("chat-a", report("w1"));
    expect((await restarted()).drainPendingNotifications("chat-a").map((n) => n.agentId)).toEqual(["w1"]);
  });

  it("a command a restart cut off is never announced as finished nor held against a new task", async () => {
    const run = await restarted();
    run.pushPendingNotification("chat-a", {
      opId: "process-px-1", status: "cancelled", summary: "", filesChanged: [], task: "node gate.mjs check B-fd1edd",
      completedAt: Date.now(), cutOff: { sessionId: "px-1", ranMs: 21 * 60_000 },
    });
    expect(run.markSurfacedViaNudge("chat-a")).toEqual([]);
    expect(run.findRecentCompletionMatching("chat-a", "node gate.mjs check B-fd1edd")).toBeNull();
    expect(run.findAnyRecentCompletion("chat-a")).toBeNull();
  });
});
