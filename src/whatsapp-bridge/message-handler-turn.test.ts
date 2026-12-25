/**
 * The paths of an inbound message the identity tests don't reach: a voice note
 * read as its transcript, and a turn that throws or defers its reply.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { calls, transcribeOggBuffer, dispatchReplyToJid } = vi.hoisted(() => ({
  calls: [] as string[],
  transcribeOggBuffer: vi.fn(),
  dispatchReplyToJid: vi.fn(),
}));

vi.mock("../bridge-voice/index.js", () => ({ transcribeOggBuffer }));
vi.mock("./voice-reply.js", () => ({
  markVoiceMirror: (phone: string) => { calls.push(`mark ${phone}`); },
  clearVoiceMirror: (phone: string) => { calls.push(`clear ${phone}`); },
  dispatchReplyToJid,
}));
vi.mock("@whiskeysockets/baileys", () => ({ downloadMediaMessage: async () => Buffer.from("ogg") }));

import { createMessagesUpsertHandler, type MessageHandlerContext } from "./message-handler.js";

const JID = "15550001@s.whatsapp.net";

function setup(onMessage: MessageHandlerContext["onMessage"]) {
  const ctx = {
    phoneNumber: "15550001",
    selfLid: null,
    allowedNumbers: new Set<string>(),
    processedMessages: new Set<string>(),
    processingLock: new Set<string>(),
    sock: {
      readMessages: vi.fn(),
      sendPresenceUpdate: vi.fn(async (state: string) => { calls.push(state); }),
    },
    onMessage,
    sendMessage: vi.fn().mockResolvedValue(true),
    sendToJid: vi.fn(async (_jid: string, text: string) => { calls.push(`send ${text}`); return true; }),
    sendVoiceToJid: vi.fn().mockResolvedValue(true),
  };
  return { ctx, handler: createMessagesUpsertHandler(ctx, null) };
}

const upsert = (id: string, message: object) => ({
  type: "notify",
  messages: [{ key: { id, remoteJid: JID, fromMe: false }, pushName: "Peter", message }],
});

beforeEach(() => {
  vi.useFakeTimers();
  calls.length = 0;
  transcribeOggBuffer.mockReset();
  dispatchReplyToJid.mockReset().mockImplementation(async (deps, jid, _phone, reply) => deps.sendToJid(jid, reply.text));
});
afterEach(() => { vi.useRealTimers(); });

describe("WhatsApp voice notes", () => {
  it("runs the turn on the transcript and asks for a voice reply", async () => {
    transcribeOggBuffer.mockResolvedValue("  what's the weather  ");
    const onMessage = vi.fn().mockResolvedValue(null);
    const { handler } = setup(onMessage);
    await handler(upsert("VOICE1", { audioMessage: {} }));
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
      text: "what's the weather", preferVoiceReply: true,
    }));
    expect(calls).toEqual(["mark 15550001", "composing", "paused", "clear 15550001"]);
  });

  it("ignores a voice note it could not transcribe", async () => {
    transcribeOggBuffer.mockRejectedValue(new Error("no ffmpeg"));
    const onMessage = vi.fn();
    const { ctx, handler } = setup(onMessage);
    await handler(upsert("VOICE2", { audioMessage: {} }));
    expect(onMessage).not.toHaveBeenCalled();
    expect(ctx.processedMessages.size).toBe(0);
  });
});

describe("WhatsApp turns that do not deliver", () => {
  it("tells the user when the agent throws, releases the phone, then retries", async () => {
    const onMessage = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue(null);
    const { ctx, handler } = setup(onMessage);
    await handler(upsert("ERR1", { conversation: "hello" }));
    expect(calls).toEqual(["composing", "send Something went wrong. Try again?", "paused", "clear 15550001"]);
    expect(ctx.processingLock.size).toBe(0);
    expect(ctx.processedMessages.has("ERR1")).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onMessage).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("sends nothing for a deferred reply and retries it (turn already running: %s)", async (running) => {
    const onMessage = vi.fn().mockResolvedValueOnce({ text: "", deferDelivery: true }).mockResolvedValue(null);
    const { ctx, handler } = setup(onMessage);
    if (running) ctx.processingLock.add("15550001");
    await handler(upsert("DEFER1", { conversation: "hello" }));
    expect(dispatchReplyToJid).not.toHaveBeenCalled();
    expect(ctx.processedMessages.has("DEFER1")).toBe(false);
    expect(ctx.processingLock.has("15550001")).toBe(running);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onMessage).toHaveBeenCalledTimes(2);
  });
});
