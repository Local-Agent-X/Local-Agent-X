/**
 * What a chat turn gives back when it ends (turn-wind-down.ts), and in what
 * order. The orchestrator's own test covers the orphaned-chat net and the
 * after-chat sync through a whole turn; this one pins the order and the net for
 * a turn that never told its client it was done.
 */
import { describe, it, expect, vi } from "vitest";

const calls = vi.hoisted(() => [] as string[]);
vi.mock("../../../session/project-folder.js", () => ({
  takeBoundFolder: () => { calls.push("takeBoundFolder"); return "apps/todo"; },
}));
vi.mock("../../../retry-context.js", () => ({ detachRetryContext: () => { calls.push("detachRetryContext"); } }));
vi.mock("../../../session/policy.js", () => ({ clearSessionAllowedTools: () => { calls.push("clearSessionAllowedTools"); } }));

import { windDownTurn } from "./turn-wind-down.js";

function endedTurn(over: Partial<Parameters<typeof windDownTurn>[0]>) {
  calls.length = 0;
  const record = (name: string) => () => { calls.push(name); };
  const session = { id: "s1", messages: [], folder: undefined as string | undefined };
  const ctx = {
    saveSession: async () => { calls.push("saveSession"); },
    agentSync: { onChatEnd: record("onChatEnd") },
    setActiveOnEvent: record("setActiveOnEvent"),
    setActiveRuntime: record("setActiveRuntime"),
    setActiveBrowserSessionId: record("setActiveBrowserSessionId"),
    chatWs: { failChat: record("failChat"), failChatIfCurrent: record("failChatIfCurrent") },
  };
  const turn = {
    sessionId: "s1", session, ctx,
    emitSse: (event: { type: string }) => { calls.push(`sse:${event.type}`); },
    releaseTurnLock: record("releaseTurnLock"),
    lockHeld: true, onEventInstalled: true, runtimeInstalled: true, retryCtxAttached: true,
    doneEmitted: true, chatToken: undefined, ...over,
  } as unknown as Parameters<typeof windDownTurn>[0];
  return { turn, session };
}

describe("windDownTurn", () => {
  it("keeps the folder bound during the turn before the lock goes, and ends the registered chat last", async () => {
    const { turn, session } = endedTurn({ chatToken: new AbortController() });
    await windDownTurn(turn);
    expect(session.folder).toBe("apps/todo");
    expect(calls).toEqual([
      "takeBoundFolder", "saveSession", "releaseTurnLock", "onChatEnd",
      "setActiveOnEvent", "setActiveRuntime", "detachRetryContext", "setActiveBrowserSessionId",
      "clearSessionAllowedTools", "failChatIfCurrent",
    ]);
  });

  it("tells both channels a turn that never sent its done has ended, and gives back only what it held", async () => {
    const { turn } = endedTurn({
      lockHeld: false, onEventInstalled: false, runtimeInstalled: false, doneEmitted: false, chatToken: new AbortController(),
    });
    await windDownTurn(turn);
    expect(calls).toEqual([
      "detachRetryContext", "setActiveBrowserSessionId", "clearSessionAllowedTools", "sse:done", "failChat",
    ]);
  });
});
