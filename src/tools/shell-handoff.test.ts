// "Send now": a message typed while the agent waits on a long shell command
// sat unread until the command ended, ten minutes behind a polling loop
// (2026-11-22). The command moves to the background and keeps running; the
// bash call returns at once so the agent's next step reads the message.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetInjectQueues, pushInject } from "../agent-loop/inject-queue.js";
import { bashTool } from "./shell-tool.js";
import { WAITING_MESSAGE_HANDOFF_MS, _setLongRunHandoffMsForTest, holdForSendNow, sendNow } from "./shell-handoff.js";
import { SESSIONS, killSession } from "./process-session.js";
import { statusOf } from "./result-helpers.js";

const dirs: string[] = [];
// A killed command holds its folder until Windows lets it go: wait for it to
// exit, then remove the folder with retries (rmSync's are ignored on Node 24),
// or the folder's removal fails the test under a loaded full-suite run.
afterEach(async () => {
  const exits: Array<Promise<void>> = [];
  for (const s of SESSIONS.values()) if (s.command.includes("lax-send-now-test")) { killSession(s); exits.push(s.exited); SESSIONS.delete(s.sessionId); }
  await Promise.race([Promise.all(exits), new Promise((r) => setTimeout(r, 10_000))]);
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

// Prints "first", then "second" after `gapMs`, then exits. The marker names
// this test's sessions for cleanup.
const twoLines = (gapMs: number) =>
  `node -e "console.log('first'); setTimeout(() => console.log('second'), ${gapMs})" # lax-send-now-test`;

function runBash(chat: string, command: string, timeout = 60_000) {
  const cwd = mkdtempSync(join(tmpdir(), "lax-send-now-"));
  dirs.push(cwd);
  return bashTool.execute({ command, timeout, _cwd: cwd, _sessionId: chat });
}

async function whenPrinted(chat: string, text: string): Promise<void> {
  // The run registers its hold before the child is up; wait for its output.
  for (let i = 0; i < 200; i++) {
    const s = [...SESSIONS.values()].find((x) => x.command.includes("lax-send-now-test"));
    if (s?.stdout.includes(text)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`${chat}: never printed ${text}`);
}

describe("Send now", () => {
  it("returns the bash call at once and the command keeps running in a process session", async () => {
    const call = runBash("chat-send-now-1", twoLines(1500));
    await new Promise((r) => setTimeout(r, 700));
    expect(sendNow("chat-send-now-1")).toBe(1);

    const result = await call;
    expect(statusOf(result)).toBe("running");
    expect(result.metadata?.moved_to_background).toBe(true);
    const id = (result as { session_id?: string }).session_id!;
    expect(result.content).toContain(`process_status({"session_id": "${id}"})`);
    expect(result.content).toContain("first");

    const session = SESSIONS.get(id)!;
    expect(session.exitedAt).toBeNull();
    await session.exited;
    expect(session.exitCode).toBe(0);
    expect(session.stdout).toContain("second");
    await whenPrinted("chat-send-now-1", "second");
  }, 30_000);

  it("keeps the command's own timeout once it is in the background", async () => {
    const call = runBash("chat-send-now-2", twoLines(60_000), 2_500);
    await new Promise((r) => setTimeout(r, 700));
    sendNow("chat-send-now-2");
    const session = SESSIONS.get((await call as { session_id?: string }).session_id!)!;
    await session.exited;
    expect(Date.now() - session.startedAt).toBeLessThan(20_000);
    expect(session.stdout).not.toContain("second");
  }, 30_000);

  it("moves nothing for a chat whose agent is not waiting on a command, nor once the command ended", async () => {
    expect(sendNow("chat-send-now-idle")).toBe(0);
    const done = await runBash("chat-send-now-3", `node -e "console.log('quick')" # lax-send-now-test`);
    expect(statusOf(done)).toBe("ok");
    expect(sendNow("chat-send-now-3")).toBe(0);
  }, 30_000);

  // An orchestrator's or another agent's words are queued the same way; the
  // three seconds are the owner's alone (review 2026-12-29).
  it("a command begun while a message waits moves after three seconds, when the owner typed it", async () => {
    pushInject("chat-told", "also look at B");
    pushInject("chat-typed", "also look at B");
    pushInject("chat-typed", "are you stuck?", undefined, undefined, undefined, true);
    const told = holdForSendNow("chat-told");
    const typed = holdForSendNow("chat-typed");
    await new Promise((r) => setTimeout(r, WAITING_MESSAGE_HANDOFF_MS + 200));
    expect([told.signal?.aborted, typed.signal?.aborted]).toEqual([false, true]);
    told.release();
    typed.release();
    _resetInjectQueues();
  }, 10_000);

  it("moves only the chat that asked", () => {
    const mine = holdForSendNow("chat-a");
    const theirs = holdForSendNow("chat-b");
    expect(sendNow("chat-a")).toBe(1);
    expect(mine.signal?.aborted).toBe(true);
    expect(theirs.signal?.aborted).toBe(false);
    theirs.release();
    expect(sendNow("chat-b")).toBe(0);
    mine.release();
  });
});

// A long run moves on its own (2026-12-10): a model gave bash a timeout long
// enough for a 37 GB download, and the chat showed nothing for ten and a half
// minutes until the user stopped it, sure the agent was looping.
describe("a command given a long timeout", () => {
  afterEach(() => _setLongRunHandoffMsForTest(undefined));

  it("moves to the background once it has run past the threshold, and keeps running", async () => {
    _setLongRunHandoffMsForTest(700);
    const result = await runBash("chat-long-run-1", twoLines(1500), 60_000);
    expect(statusOf(result)).toBe("running");
    expect(result.metadata).toMatchObject({ moved_to_background: true, moved_because: "long-run" });
    expect(result.content).toContain("Tell the user it is running");
    expect(result.content).toContain("first");
    const session = SESSIONS.get((result as { session_id?: string }).session_id!)!;
    await session.exited;
    expect(session.exitCode).toBe(0);
    expect(session.stdout).toContain("second");
  }, 30_000);

  // 2026-12-12: the merge gate's `npm ci` of the base was moved at two minutes,
  // read as failed while it ran on, and every code worker's branch was kept.
  it("never moves a harness command, which runs to its end and returns its exit", async () => {
    _setLongRunHandoffMsForTest(700);
    const cwd = mkdtempSync(join(tmpdir(), "lax-send-now-"));
    dirs.push(cwd);
    const result = await bashTool.execute({ command: twoLines(1500), timeout: 60_000, _cwd: cwd, _sessionId: "chat-long-run-h", _runToEnd: true });
    expect(statusOf(result)).toBe("ok");
    expect(result.content).toContain("second");
    expect(result.metadata).not.toHaveProperty("moved_to_background");
  }, 30_000);

  it("leaves a command on bash's default timeout alone: it ends as before", async () => {
    _setLongRunHandoffMsForTest(5_000);
    const result = await runBash("chat-long-run-2", twoLines(1500), 4_000); // timeout not past the threshold
    expect(statusOf(result)).toBe("ok");
    expect(result.content).toContain("second");
  }, 30_000);

  it("arms only for a timeout past the threshold, and a sent message still reads as one", () => {
    expect(holdForSendNow(undefined, { timeoutMs: 120_000, longRunAfterMs: 120_000 }).signal).toBeUndefined();
    const hold = holdForSendNow("chat-long-run-3", { timeoutMs: 600_000, longRunAfterMs: 120_000 });
    expect(hold.signal?.aborted).toBe(false);
    sendNow("chat-long-run-3");
    expect(hold.reason()).toBe("send-now");
    hold.release();
  });

  it("moved with the owner's button does not tell the model of a message", async () => {
    const call = runBash("chat-by-hand", twoLines(1500));
    await new Promise((r) => setTimeout(r, 700));
    expect(sendNow("chat-by-hand", "by-hand")).toBe(1);
    const result = await call;
    expect(result.metadata).toMatchObject({ moved_to_background: true, moved_because: "by-hand" });
    expect(result.content).toContain("The user moved this command to the background");
    expect(result.content).not.toContain("message");
  });
});
