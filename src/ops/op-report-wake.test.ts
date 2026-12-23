// The chat that started a background op is woken when it ends, so its agent
// reports it at once (the Home Remote build failed and the chat heard only a
// canned nudge two minutes later, 2026-11-16).
import { describe, it, expect, beforeEach, vi } from "vitest";

const { busy, handled, openTasks } = vi.hoisted(() => ({
  busy: { value: false, release: null as null | (() => void) },
  handled: [] as Array<{ sessionId: string; message: string }>,
  openTasks: [] as Array<{ description: string }>,
}));
vi.mock("../tools/task-tools.js", () => ({ getOpenTasksForSession: () => openTasks }));
vi.mock("../chat-ws/chat-handler.js", () => ({
  getChatHandler: () => (sessionId: string, message: string) => { handled.push({ sessionId, message }); },
}));
vi.mock("../session/turn-lock.js", () => ({
  hasActiveTurn: () => busy.value,
  onTurnRelease: (_s: string, cb: () => void) => { busy.release = cb; },
}));

import { needsTheAgent, noteEndedOp, wakeChatForEndedOp, opReportMessage, _flushOpReportWakeForTest, _resetOpReportWakeForTest } from "./op-report-wake.js";
import { pushPendingNotification, drainPendingNotifications, takeWorkerReports } from "./pending-notifications.js";
import { setIdleNudgeBroadcaster } from "./idle-nudge.js";

const SESSION = "chat-abc";
function ended(opId: string, status: "completed" | "failed" = "failed") {
  pushPendingNotification(SESSION, { opId, status, summary: "smoke failed", filesChanged: [], task: `Build app "${opId}"`, completedAt: Date.now() });
  return { opId, task: `Build app "${opId}"`, status };
}

beforeEach(() => {
  _resetOpReportWakeForTest();
  drainPendingNotifications(SESSION);
  handled.length = 0;
  busy.value = false;
  busy.release = null;
  openTasks.length = 0;
  setIdleNudgeBroadcaster(null as never);
});

describe("op report wake", () => {
  it("wakes an idle chat with an app-marked message naming the op and how it ended", () => {
    wakeChatForEndedOp(SESSION, ended("home-remote"));
    _flushOpReportWakeForTest(SESSION);
    expect(handled).toHaveLength(1);
    expect(handled[0].sessionId).toBe(SESSION);
    expect(handled[0].message).toContain("not typed by the user");
    expect(handled[0].message).toContain('"Build app "home-remote"" failed');
  });

  it("an op noted without a wake rides the next wake's report and wakes nothing alone", () => {
    vi.useFakeTimers();
    try {
      noteEndedOp(SESSION, ended("first-worker", "failed"));
      vi.advanceTimersByTime(60_000);
      expect(handled).toHaveLength(0);
      wakeChatForEndedOp(SESSION, ended("last-worker", "completed"));
      vi.advanceTimersByTime(60_000);
    } finally {
      vi.useRealTimers();
    }
    expect(handled).toHaveLength(1);
    expect(handled[0].message).toMatch(/"Build app "first-worker"" failed[\s\S]*"Build app "last-worker"" finished/);
  });

  // A wake is a whole chat turn over the whole conversation: one re-read a
  // 2.8M-token chat to say a build finished.
  it("an op that finished with nothing left to do posts the notice at once and wakes no model", () => {
    const notices: Array<{ text: string }> = [];
    setIdleNudgeBroadcaster((_s, event) => { notices.push(event as never); });
    wakeChatForEndedOp(SESSION, ended("clean", "completed"));
    _flushOpReportWakeForTest(SESSION);
    expect(handled).toHaveLength(0);
    expect(notices).toHaveLength(1);
    expect(notices[0].text).toContain("just finished");
    // The result stays queued for the agent's next real turn.
    expect(drainPendingNotifications(SESSION).map((n) => n.opId)).toEqual(["clean"]);
  });

  it("a finished op still wakes the chat while steps of the user's request are open", () => {
    openTasks.push({ description: "Install the APK and test it" });
    wakeChatForEndedOp(SESSION, ended("step", "completed"));
    _flushOpReportWakeForTest(SESSION);
    expect(handled).toHaveLength(1);
    expect(handled[0].message).toContain("Install the APK and test it");
  });

  // A chat that kept no plan sent a reviewer to read its change, said it would
  // fix what the review found, and sat idle with the findings until the user
  // wrote "go on" (2026-12-23). The idle notice never announces a worker's
  // report, so without the wake nothing told anyone.
  it("a report the chat's agent asked for wakes the chat when the work finished cleanly and no plan is open", () => {
    const notices: unknown[] = [];
    setIdleNudgeBroadcaster((_s, event) => { notices.push(event); });
    pushPendingNotification(SESSION, { opId: "agent-rev", agentId: "rev", subAgent: true, status: "completed", summary: "Verdict: changes needed.", filesChanged: [], task: "Reviewer", completedAt: Date.now() });
    wakeChatForEndedOp(SESSION, { opId: "agent-rev", task: "Reviewer: read the uncommitted change", status: "completed", askedByAgent: true });
    _flushOpReportWakeForTest(SESSION);
    expect(handled).toHaveLength(1);
    expect(handled[0].message).toContain('"Reviewer: read the uncommitted change" finished');
    expect(handled[0].message).toContain("Reporting is not finishing");
    expect(notices).toHaveLength(0);
  });

  it("a worker's clean report nobody's agent asked for wakes nothing, as any finished op", () => {
    pushPendingNotification(SESSION, { opId: "agent-job", agentId: "job", subAgent: true, status: "completed", summary: "Inbox checked.", filesChanged: [], task: "Bob", completedAt: Date.now() });
    wakeChatForEndedOp(SESSION, { opId: "agent-job", task: "Bob: check the inbox", status: "completed" });
    _flushOpReportWakeForTest(SESSION);
    expect(handled).toHaveLength(0);
  });

  it("needs the agent for unfinished work, open steps, or a report the agent asked for", () => {
    const done = { opId: "o", task: "t", status: "completed" as const };
    expect(needsTheAgent([done], [])).toBe(false);
    expect(needsTheAgent([done], ["Commit the fix"])).toBe(true);
    expect(needsTheAgent([{ ...done, status: "partial" }], [])).toBe(true);
    expect(needsTheAgent([done, { ...done, opId: "p", askedByAgent: true }], [])).toBe(true);
  });

  // A report the chat read while it was still working (turn-loop/worker-reports.ts)
  // is not told to it again: the wake names the workers it has not heard from.
  it("names only the workers whose reports the running turn did not already take", () => {
    const worker = (id: string) => {
      pushPendingNotification(SESSION, { opId: `agent-${id}`, agentId: id, subAgent: true, status: "failed", summary: "tests fail", filesChanged: [], task: "Code worker", completedAt: Date.now() });
      return { opId: `agent-${id}`, task: `Code worker: build ${id}`, status: "failed" as const };
    };
    noteEndedOp(SESSION, worker("physics"));
    expect(takeWorkerReports(SESSION).map((n) => n.agentId)).toEqual(["physics"]);
    wakeChatForEndedOp(SESSION, worker("render"));
    _flushOpReportWakeForTest(SESSION);
    expect(handled).toHaveLength(1);
    expect(handled[0].message).toContain("build render");
    expect(handled[0].message).not.toContain("build physics");
  });

  it("wakes nothing when the running turn took every report", () => {
    pushPendingNotification(SESSION, { opId: "agent-w", agentId: "w", subAgent: true, status: "failed", summary: "x", filesChanged: [], task: "Code worker", completedAt: Date.now() });
    wakeChatForEndedOp(SESSION, { opId: "agent-w", task: "Code worker: build w", status: "failed" });
    takeWorkerReports(SESSION);
    _flushOpReportWakeForTest(SESSION);
    expect(handled).toHaveLength(0);
  });

  it("reports ops that end together in one turn", () => {
    wakeChatForEndedOp(SESSION, ended("a"));
    wakeChatForEndedOp(SESSION, ended("b", "completed"));
    _flushOpReportWakeForTest(SESSION);
    expect(handled).toHaveLength(1);
    expect(handled[0].message).toMatch(/"Build app "a"" failed[\s\S]*"Build app "b"" finished/);
  });

  it("waits out a running turn, then wakes nothing if that turn already took the result", () => {
    busy.value = true;
    wakeChatForEndedOp(SESSION, ended("x"));
    _flushOpReportWakeForTest(SESSION);
    expect(handled).toHaveLength(0);
    busy.value = false;
    drainPendingNotifications(SESSION); // the user's turn drained the queue
    busy.release?.();
    _flushOpReportWakeForTest(SESSION);
    expect(handled).toHaveLength(0);
  });

  it("wakes after a running turn ends when the result is still waiting", () => {
    busy.value = true;
    wakeChatForEndedOp(SESSION, ended("y"));
    _flushOpReportWakeForTest(SESSION);
    busy.value = false;
    busy.release?.();
    _flushOpReportWakeForTest(SESSION);
    expect(handled).toHaveLength(1);
  });

  it("never wakes a background job, sub-agent or worker session", () => {
    for (const s of ["dream-1", "cron-1", "mail-watch-1", "agent-1", "op_app_build_1"]) {
      wakeChatForEndedOp(s, { opId: "z", task: "t", status: "failed" });
      _flushOpReportWakeForTest(s);
    }
    expect(handled).toHaveLength(0);
  });

  it("asks for a short report and no work the user never asked for", () => {
    const text = opReportMessage([{ opId: "o", task: "t", status: "partial" }]);
    expect(text).toContain("stopped before finishing");
    expect(text).toContain("Do not start work the user never asked for");
  });

  // The chat that handed "install it and test it" to a worker reported that
  // the worker stopped early, then stopped itself (Label Check Sol, 2026-11-26).
  it("tells the chat to carry on with a request the ended work was part of", () => {
    const text = opReportMessage([{ opId: "o", task: "t", status: "completed" }]);
    expect(text).toContain("Reporting is not finishing");
    expect(text).not.toContain("still has these steps open");
  });

  it("names the plan steps still open, each on one clipped line", () => {
    const text = opReportMessage(
      [{ opId: "o", task: "t", status: "completed" }],
      ["Obtain and install\nthe current preview APK", "x".repeat(300)],
    );
    expect(text).toContain("  1. Obtain and install the current preview APK");
    expect(text).toContain(`  2. ${"x".repeat(100)}\n`);
    expect(text.indexOf("still has these steps open")).toBeLessThan(text.indexOf("Reporting is not finishing"));
  });
});
