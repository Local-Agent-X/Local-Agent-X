/** A spoken turn's thread gets its next summary written while the call is quiet,
 *  once the turn is saved; a turn a newer one replaced starts none. */
import { afterEach, expect, it, vi } from "vitest";
import type { Session } from "../types.js";

const calls = vi.hoisted(() => [] as unknown[]);
vi.mock("../agent-request/prepare-request/summary-while-idle.js", () => ({
  writeSummaryWhileIdle: (session: Session, ranOn: unknown) => { calls.push([session.messages.length, ranOn]); },
}));
vi.mock("../canonical-loop/index.js", () => ({}));

import { releaseTurn, tryAcquireOrReplace } from "../session/turn-lock.js";
import { claimVoiceTurn, commitVoiceTurn } from "./voice-turn-guard.js";

const id = "voice-summary-ahead";
const ranOn = { provider: "local", model: "qwen" };
afterEach(() => { releaseTurn(id); calls.length = 0; });

const commit = (turnSignal: AbortSignal) => commitVoiceTurn({
  session: { id, title: "t", messages: [], createdAt: 0, updatedAt: 0 } as unknown as Session,
  sessionId: id, turnSignal, rows: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }],
  turnMessages: null, userText: "hi", replyText: "hello", ranOn,
  memoryManager: { persistTurn: async () => {} }, saveSession: () => { calls.push("saved"); },
});

it("starts it on the saved thread, with the model the turn ran on", async () => {
  const slot = await claimVoiceTurn(id, new AbortController().signal);
  expect(await commit(slot!.signal)).toBe(true);
  expect(calls).toEqual(["saved", [2, ranOn]]);
});

it("starts none for a turn that no longer holds the thread", async () => {
  const slot = await claimVoiceTurn(id, new AbortController().signal);
  vi.useFakeTimers();
  const typed = tryAcquireOrReplace(id, new AbortController(), "chat");
  await vi.advanceTimersByTimeAsync(5_000);
  vi.useRealTimers();
  await typed;
  expect(await commit(slot!.signal)).toBe(false);
  expect(calls).toEqual([]);
});
