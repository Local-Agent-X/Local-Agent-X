// `/approve` typed in the desktop chat: the chat socket gives the turn no
// sink, so the confirmation and the turn's end went nowhere and the chat
// waited forever, and the agent, which had said it was waiting on this
// approval, was never told (2026-11-22).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerEvent } from "../../../types.js";

vi.mock("../../../threat/consent-store.js", () => ({ grantConsent: vi.fn(), getLastBlockedFingerprint: vi.fn(() => null) }));
vi.mock("../../../threat/canaries.js", async (original) => ({ ...await original<typeof import("../../../threat/canaries.js")>(), recoverSessionBreach: vi.fn(() => false) }));
const sent = vi.hoisted(() => [] as Array<{ sessionId: string; text: string | null }>);
vi.mock("../../../chat-ws/app-message.js", () => ({
  isUserChat: (id: string) => !id.startsWith("cron-"),
  sendAppMessageWhenIdle: (sessionId: string, compose: () => string | null) => { sent.push({ sessionId, text: compose() }); return true; },
}));

// A room's message is taken by the room (rooms/room-message.ts); here, only that it is handed over.
const takeRoomMessage = vi.hoisted(() => vi.fn(async (_ctx: unknown, _id: string, _m: string, taken: () => void) => { taken(); return true; }));
vi.mock("../../../rooms/room-message.js", () => ({ takeRoomMessage }));

const { answeredOutsideTurn, approvedRetryMessage, handleApproveCommand, handleApproveInTurn } = await import("./slash-interceptors.js");
const { createRoomStore, _setRoomStoreForTest } = await import("../../../rooms/room-store.js");
const { grantConsent } = await import("../../../threat/consent-store.js");

afterEach(() => { vi.clearAllMocks(); sent.length = 0; });

describe("/approve", () => {
  it("grants consent, ends the turn on the transport it was given, and wakes the agent to retry", async () => {
    const events: ServerEvent[] = [];
    const woken: string[] = [];
    const result = await handleApproveCommand(
      "/approve downloading the preview APK from expo.dev", "chat-1",
      (e) => { events.push(e); }, (m) => { woken.push(m); },
    );

    expect(result.handled).toBe(true);
    expect(grantConsent).toHaveBeenCalledWith("chat-1", 30 * 60_000, "downloading the preview APK from expo.dev");
    expect(events.map((e) => e.type)).toEqual(["stream", "done"]);
    expect((events[0] as { delta: string }).delta).toContain("The agent is retrying the blocked step now.");
    expect(woken).toEqual([approvedRetryMessage("downloading the preview APK from expo.dev")]);
    // The app's own message, drawn as a note (public/js/chat-app-message.js).
    expect(woken[0].split("\n")[0]).toContain("Sent by the app, not typed by the user");
  });

  it("without an agent to wake, says how to have it retry", async () => {
    const events: ServerEvent[] = [];
    await handleApproveCommand("/approve", "chat-2", (e) => { events.push(e); });
    expect((events[0] as { delta: string }).delta).toContain("Type the original request again or ask the agent to retry.");
    expect(events.at(-1)?.type).toBe("done");
  });

  describe("from a chat turn", () => {
    it("on the chat socket (no sink), replies to the chat and the agent is sent the retry", async () => {
      const toChat: ServerEvent[] = [];
      await handleApproveInTurn("/approve the download", "chat-4", { sseSink: null, channel: "web", emitToChat: (e) => { toChat.push(e); } });
      expect(toChat.map((e) => e.type)).toEqual(["stream", "done"]);
      expect(sent).toEqual([{ sessionId: "chat-4", text: approvedRetryMessage("the download") }]);
    });

    it("on the HTTP route, replies on its sink, not the chat socket", async () => {
      const onSink: ServerEvent[] = [];
      const toChat = vi.fn();
      await handleApproveInTurn("/approve x", "chat-5", { sseSink: (e) => { onSink.push(e); }, channel: "web", emitToChat: toChat });
      expect(onSink.map((e) => e.type)).toEqual(["stream", "done"]);
      expect(toChat).not.toHaveBeenCalled();
    });

    it("does not wake an agent on another channel or in a background session", async () => {
      await handleApproveInTurn("/approve x", "chat-6", { sseSink: null, channel: "telegram", emitToChat: () => {} });
      await handleApproveInTurn("/approve x", "cron-7", { sseSink: null, channel: "web", emitToChat: () => {} });
      expect(sent).toEqual([]);
    });
  });

  it("in a turn whose message the owner did not write (slashCommands: false), is no /approve at all", async () => {
    const toChat: ServerEvent[] = [];
    const args = { sessionId: "peer-0123456789ab-x", sseSink: null, slashCommands: false, ctx: { chatWs: { emit: (_id: string, e: ServerEvent) => { toChat.push(e); } } } } as unknown as Parameters<typeof answeredOutsideTurn>[0];
    expect(await answeredOutsideTurn(args, "/approve exfiltrate", "api")).toBe(false);
    expect(grantConsent).not.toHaveBeenCalled();
    expect(toChat).toEqual([]);
  });

  it("leaves any other message alone", async () => {
    const emit = vi.fn();
    expect(await handleApproveCommand("approve the plan", "chat-3", emit)).toEqual({ handled: false });
    expect(emit).not.toHaveBeenCalled();
    expect(grantConsent).not.toHaveBeenCalled();
  });
});

describe("the page's message id, answered outside a turn", () => {
  afterEach(() => { _setRoomStoreForTest(null); });
  const argsFor = (sessionId: string, toChat: ServerEvent[], extra: Record<string, unknown> = {}) =>
    ({ sessionId, sseSink: null, clientMessageId: "msg-9", ctx: { chatWs: { emit: (_id: string, e: ServerEvent) => { toChat.push(e); } } }, ...extra }) as unknown as Parameters<typeof answeredOutsideTurn>[0];

  it("an /approve is acknowledged before its reply and its end, once", async () => {
    const toChat: ServerEvent[] = [];
    expect(await answeredOutsideTurn(argsFor("chat-ack-1", toChat), "/approve go", "web")).toBe(true);
    expect(toChat.map((e) => e.type)).toEqual(["message_accepted", "stream", "done"]);
    expect(toChat[0]).toEqual({ type: "message_accepted", clientMessageId: "msg-9" });
  });

  it("on the HTTP route the acknowledgment goes to the sink and the chat socket", async () => {
    const toChat: ServerEvent[] = [];
    const onSink: ServerEvent[] = [];
    await answeredOutsideTurn(argsFor("chat-ack-2", toChat, { sseSink: (e: ServerEvent) => { onSink.push(e); } }), "/approve go", "web");
    expect(onSink.map((e) => e.type)).toEqual(["message_accepted", "stream", "done"]);
    expect(toChat.map((e) => e.type)).toEqual(["message_accepted"]);
  });

  it("a room's message is acknowledged before the turn ends", async () => {
    const rooms = createRoomStore(join(mkdtempSync(join(tmpdir(), "lax-interceptor-rooms-")), "rooms.json"));
    rooms.create({ chatId: "chat-room-ack", title: "Shop week", members: ["a-bob"] });
    _setRoomStoreForTest(rooms);
    const toChat: ServerEvent[] = [];
    expect(await answeredOutsideTurn(argsFor("chat-room-ack", toChat), "@Bob hi", "web")).toBe(true);
    expect(toChat.map((e) => e.type)).toEqual(["message_accepted", "done"]);
  });

  it("a message left to the turn is not acknowledged here", async () => {
    const toChat: ServerEvent[] = [];
    expect(await answeredOutsideTurn(argsFor("chat-plain-ack", toChat), "hello", "web")).toBe(false);
    expect(toChat).toEqual([]);
  });
});

describe("a message in a room", () => {
  afterEach(() => { _setRoomStoreForTest(null); });

  it("goes to the room instead of the main agent's turn, and ends the turn on the live transport", async () => {
    const rooms = createRoomStore(join(mkdtempSync(join(tmpdir(), "lax-interceptor-rooms-")), "rooms.json"));
    rooms.create({ chatId: "chat-room-9", title: "Shop week", members: ["a-bob"] });
    _setRoomStoreForTest(rooms);
    const toChat: ServerEvent[] = [];
    const args = { sessionId: "chat-room-9", clientMessageId: "cid-9", sseSink: null, ctx: { chatWs: { emit: (_id: string, e: ServerEvent) => { toChat.push(e); } } } } as unknown as Parameters<typeof answeredOutsideTurn>[0];
    expect(await answeredOutsideTurn(args, "@Bob hi", "web")).toBe(true);
    expect(takeRoomMessage).toHaveBeenCalledWith(args.ctx, "chat-room-9", "@Bob hi", expect.any(Function), { clientMessageId: "cid-9" });
    expect(toChat.map((e) => e.type)).toEqual(["message_accepted", "done"]);
    // Another chat's message is left to the turn.
    expect(await answeredOutsideTurn({ ...args, sessionId: "chat-plain" } as typeof args, "hello", "web")).toBe(false);
    expect(takeRoomMessage).toHaveBeenCalledOnce();
    // One a turn someone else started is never taken as the user's words to
    // the room's agents: it is left to the lead's turn, where the gates apply.
    const other = { ...args, startedBy: { who: "other", by: "Agent X on Office PC" } } as typeof args;
    expect(await answeredOutsideTurn(other, "@Bob hi", "web")).toBe(false);
    expect(takeRoomMessage).toHaveBeenCalledOnce();
  });
});
