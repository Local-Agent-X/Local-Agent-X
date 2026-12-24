// A message sent to a chat whose turn is parked until its provider answers
// sends that turn again at once. A rate limit is waited until it lifts
// (canonical-loop/turn-loop/provider-recovery-ladder.ts), which can be hours:
// queued alone, the message would be read only when the wait ended.
import { afterEach, describe, expect, it, vi } from "vitest";

const sentNow = vi.hoisted(() => ({ ops: [] as string[] }));
vi.mock("../canonical-loop/index.js", () => ({ opSendParkedNow: (opId: string) => { sentNow.ops.push(opId); return true; } }));

import { handleInject } from "./inject-router.js";
import { releaseOpFromSession, trackOpForSession } from "../ops/session-bridge.js";
import { drainInjects, _resetInjectQueues } from "../agent-loop/inject-queue.js";

const CHAT = "chat-inject-parked";
const OP = "op_chat_turn_parked";

afterEach(() => { _resetInjectQueues(); releaseOpFromSession(OP); sentNow.ops.length = 0; });

describe("a message to a chat with a live turn", () => {
  it("is queued for the turn, and the turn is asked to go again now if it is parked", async () => {
    trackOpForSession(OP, CHAT);
    handleInject(CHAT, "the limit should be back, keep going", "inj-1");
    await vi.waitFor(() => expect(sentNow.ops).toEqual([OP]));
    expect(drainInjects(CHAT).map((i) => i.text)).toEqual(["the limit should be back, keep going"]);
  });
});
