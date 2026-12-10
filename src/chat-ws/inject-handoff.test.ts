// A queued message moves the shell commands the chat waits on to the
// background, so the agent reads it at its next step. Live 2026-12-10: a
// message from the phone (no Send now button there) sat behind a 25-minute
// `sleep` until the user stopped the turn.
import { afterEach, describe, expect, it } from "vitest";
import { handleInject } from "./inject-router.js";
import { holdForSendNow } from "../tools/shell-handoff.js";
import { getTurnRegistry, releaseTurn } from "../session/turn-lock.js";
import { drainInjects, _resetInjectQueues } from "../agent-loop/inject-queue.js";

const CHAT = "chat-inject-handoff";
const OTHER = "chat-inject-handoff-other";

afterEach(() => { _resetInjectQueues(); releaseTurn(CHAT); });

describe("a queued message frees the turn from a waiting shell command", () => {
  it("moves this chat's waiting command to the background and queues the message", () => {
    expect(getTurnRegistry().acquireTurn(CHAT, new AbortController(), "running")).toBe(true);
    const mine = holdForSendNow(CHAT);
    const theirs = holdForSendNow(OTHER);

    handleInject(CHAT, "Still going? How long has it been?");

    expect(mine.signal!.aborted).toBe(true);
    expect(theirs.signal!.aborted).toBe(false);
    expect(drainInjects(CHAT).map((i) => i.text)).toEqual(["Still going? How long has it been?"]);
    mine.release(); theirs.release();
  });

  it("a message that starts a new turn moves nothing", () => {
    const hold = holdForSendNow(CHAT);
    handleInject(CHAT, "hello");
    expect(hold.signal!.aborted).toBe(false);
    hold.release();
  });
});
