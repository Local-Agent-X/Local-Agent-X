// A queued message moves the shell commands the chat waits on to the
// background, so the agent reads it at its next step. Live 2026-12-10: a
// message from the phone (no Send now button there) sat behind a 25-minute
// `sleep` until the user stopped the turn.
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleInject } from "./inject-router.js";
import { holdForSendNow, WAITING_MESSAGE_HANDOFF_MS } from "../tools/shell-handoff.js";
import { getTurnRegistry, releaseTurn } from "../session/turn-lock.js";
import { drainInjects, pushInject, _resetInjectQueues } from "../agent-loop/inject-queue.js";
import { getChatHandler, setChatHandler } from "./chat-handler.js";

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

  it("moves a command begun while the message already waits, too, after a moment for a quick one", () => {
    vi.useFakeTimers();
    try {
      expect(getTurnRegistry().acquireTurn(CHAT, new AbortController(), "running")).toBe(true);
      const first = holdForSendNow(CHAT);
      handleInject(CHAT, "Still going?");
      expect(first.signal!.aborted).toBe(true);
      first.release();
      for (const _ of ["second", "third"]) {
        const next = holdForSendNow(CHAT, { timeoutMs: 120_000 });
        expect(next.signal!.aborted).toBe(false);
        vi.advanceTimersByTime(WAITING_MESSAGE_HANDOFF_MS);
        expect(next.signal!.aborted).toBe(true);
        next.release();
      }
      drainInjects(CHAT);
      const later = holdForSendNow(CHAT, { timeoutMs: 120_000 });
      vi.advanceTimersByTime(60_000);
      expect(later.signal!.aborted).toBe(false);
      later.release();
    } finally { vi.useRealTimers(); }
  });

  it("a message that starts a new turn moves nothing", () => {
    const hold = holdForSendNow(CHAT);
    handleInject(CHAT, "hello");
    expect(hold.signal!.aborted).toBe(false);
    hold.release();
  });
});

// A photo sent mid-turn used to be dropped: the inject carried only words.
describe("a message with a photo", () => {
  const photo = { isImage: true, name: "cat.png", url: "/uploads/cat.png" };

  it("is queued with its photo while a turn runs", () => {
    expect(getTurnRegistry().acquireTurn(CHAT, new AbortController(), "running")).toBe(true);
    handleInject(CHAT, "what breed?", "inj-a", [photo]);
    expect(drainInjects(CHAT)).toEqual([{ id: "inj-a", text: "what breed?", attachments: [photo], typed: true, ownerMessage: expect.any(Number) }]);
  });

  it("is queued even with no words, and is never taken for a double-send of the same text", () => {
    expect(getTurnRegistry().acquireTurn(CHAT, new AbortController(), "running")).toBe(true);
    pushInject(CHAT, "look", "inj-0");
    handleInject(CHAT, "look", "inj-b", [photo]);
    handleInject(CHAT, "", "inj-c", [photo]);
    expect(drainInjects(CHAT).map((i) => i.id)).toEqual(["inj-0", "inj-b", "inj-c"]);
  });

  it("starts a new turn with its photo when nothing is running", () => {
    const before = getChatHandler();
    const handler = vi.fn();
    setChatHandler(handler);
    try {
      handleInject(CHAT, "what breed?", "inj-d", [photo]);
      expect(handler).toHaveBeenCalledWith(CHAT, "what breed?", [photo], { typed: true, injectId: "inj-d" }, expect.objectContaining({ myTurn: expect.any(Function) }));
    } finally {
      setChatHandler(before as Parameters<typeof setChatHandler>[0]);
    }
  });
});
