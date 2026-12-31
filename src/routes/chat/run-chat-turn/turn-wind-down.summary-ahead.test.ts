/** When a chat turn ends, its next summary is started: after the slot is given
 *  back, and only for a turn that ran and left the chat idle. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as unknown[]);
const active = vi.hoisted(() => ({ turn: false }));
vi.mock("../../../agent-request/prepare-request/summary-while-idle.js", () => ({
  writeSummaryWhileIdle: (session: { id: string }, ranOn: unknown) => { calls.push([session.id, ranOn]); },
}));
vi.mock("../../../session/turn-lock.js", () => ({ hasActiveTurn: () => active.turn }));
vi.mock("../../../session/project-folder.js", () => ({ takeBoundFolder: () => undefined }));
vi.mock("../../../retry-context.js", () => ({ detachRetryContext: () => {} }));
vi.mock("../../../session/policy.js", () => ({ clearSessionAllowedTools: () => {} }));

import { windDownTurn } from "./turn-wind-down.js";

const ranOn = { provider: "xai", model: "grok-4.7" };
const end = (over: Record<string, unknown> = {}) => windDownTurn({
  sessionId: "s1", session: { id: "s1", messages: [] },
  ctx: { agentSync: { onChatEnd: () => {} }, setActiveBrowserSessionId: () => {}, chatWs: {} },
  emitSse: () => {}, releaseTurnLock: () => { calls.push("released"); },
  lockHeld: true, onEventInstalled: false, runtimeInstalled: false, retryCtxAttached: false,
  doneEmitted: true, chatToken: undefined, ranOn, ...over,
} as unknown as Parameters<typeof windDownTurn>[0]);

beforeEach(() => { calls.length = 0; active.turn = false; });

describe("windDownTurn and the next summary", () => {
  it("starts it once the turn has given its slot back", async () => {
    await end();
    expect(calls).toEqual(["released", ["s1", ranOn]]);
  });

  it("starts none for a turn that never ran, one sent a capped history, or a chat already on its next turn", async () => {
    await end({ lockHeld: false });
    await end({ ranOn: undefined });
    active.turn = true;
    await end();
    expect(calls).toEqual(["released", "released"]);
  });
});
