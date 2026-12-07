// A message the app sends while the chat's turn is running waits for that turn
// and is then sent. Until 2026-11-27 it was lost: the wait hooked the turn's
// release from inside that release, which had already fired.
import { describe, it, expect, afterEach, vi } from "vitest";
import { setChatHandler } from "./chat-handler.js";
import { sendAppMessageWhenIdle } from "./app-message.js";
import { acquireTurn, releaseTurn } from "../session/turn-lock.js";
import { clearRateLimitLines, noteRateLimited } from "../rate-limit-line.js";

const CHAT = "chat-app-message";
const nextMacrotask = () => new Promise((r) => setTimeout(r, 10));
afterEach(() => releaseTurn(CHAT));

describe("an app message asked for during a turn", () => {
  it("is sent once the turn ends, composed then", async () => {
    const sent: string[] = [];
    let ended = 0;
    setChatHandler(async (_sessionId, message) => { sent.push(message); });
    acquireTurn(CHAT, new AbortController());
    let state = "asked";
    expect(sendAppMessageWhenIdle(CHAT, () => `a build ended (${state})`, () => { ended++; })).toBe(true);
    await nextMacrotask();
    expect(sent).toEqual([]);
    state = "sent";
    releaseTurn(CHAT);
    await nextMacrotask();
    expect(sent).toEqual(["a build ended (sent)"]);
    expect(ended).toBe(1);
  });

  it("never claims the owner sent it: only a signed-in client's own frame does", async () => {
    const metas: unknown[] = [];
    setChatHandler(async (_sessionId, _message, _attachments, meta) => { metas.push(meta); });
    sendAppMessageWhenIdle(CHAT, () => "a build ended");
    await nextMacrotask();
    expect(metas).toEqual([{ channel: "web" }]);
  });

  it("is dropped, and says so, when there is nothing to send any more", async () => {
    const sent: string[] = [];
    let ended = 0;
    setChatHandler(async (_sessionId, message) => { sent.push(message); });
    acquireTurn(CHAT, new AbortController());
    sendAppMessageWhenIdle(CHAT, () => null, () => { ended++; });
    releaseTurn(CHAT);
    await nextMacrotask();
    expect(sent).toEqual([]);
    expect(ended).toBe(1);
  });
});

// A turn started while the chat's model refuses with a rate limit fails at
// once and leaves an error in the chat: a build posted one per lost chunk,
// every 30 minutes for hours (2026-12-07).
describe("an app message to a chat whose model is rate-limited", () => {
  afterEach(() => { vi.useRealTimers(); clearRateLimitLines(); });

  it("waits until the limit lifts, then is sent, composed then", async () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    setChatHandler(async (_sessionId, message) => { sent.push(message); });
    noteRateLimited("opus", 30 * 60_000, Date.now(), CHAT);
    let state = "asked";
    sendAppMessageWhenIdle(CHAT, () => `a build decision (${state})`);
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    expect(sent).toEqual([]);
    state = "sent";
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toEqual(["a build decision (sent)"]);
  });

  it("is sent at once when another chat's model is the one refusing", async () => {
    const sent: string[] = [];
    setChatHandler(async (_sessionId, message) => { sent.push(message); });
    noteRateLimited("opus", 30 * 60_000, Date.now(), "another-chat");
    sendAppMessageWhenIdle(CHAT, () => "a build ended");
    await nextMacrotask();
    expect(sent).toEqual(["a build ended"]);
  });
});
