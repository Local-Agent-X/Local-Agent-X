/**
 * Inbound WhatsApp media must reach the model, not vanish. Before this path,
 * message-handler only extracted text/caption: an uncaptioned photo/doc was
 * dead silence and a captioned one forwarded the caption with no hint an image
 * existed. describeInboundMedia downloads the bytes to ~/.lax/uploads and hands
 * the agent a served /uploads URL + local path (mirroring the Telegram path).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { dispatchReplyToJid } = vi.hoisted(() => ({ dispatchReplyToJid: vi.fn() }));

// Keep the module lightweight — the handler statically imports voice-reply,
// which pulls the voice/STT stack we don't exercise here.
vi.mock("../bridge-voice/index.js", () => ({}));
vi.mock("../voice/index.js", () => ({}));
vi.mock("./voice-reply.js", () => ({
  markVoiceMirror: vi.fn(),
  clearVoiceMirror: vi.fn(),
  dispatchReplyToJid,
}));

const DATA_DIR = mkdtempSync(join(tmpdir(), "wa-media-test-"));
const UPLOADS = join(DATA_DIR, "uploads");

const downloadMediaMessage = vi.fn(async () => Buffer.from("fake-media-bytes"));
vi.mock("@whiskeysockets/baileys", () => ({ downloadMediaMessage }));
vi.mock("../config.js", () => ({
  getRuntimeConfig: () => ({ port: 7007 }),
}));

import { createMessagesUpsertHandler, describeInboundMedia } from "./message-handler.js";

describe("describeInboundMedia — inbound media reaches the model", () => {
  beforeEach(() => { downloadMediaMessage.mockClear(); vi.stubEnv("LAX_DATA_DIR", DATA_DIR); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("returns '' for a plain text message (no media to forward)", async () => {
    expect(await describeInboundMedia({ message: { conversation: "hi" } })).toBe("");
    expect(downloadMediaMessage).not.toHaveBeenCalled();
  });

  it("downloads an UNCAPTIONED photo and hands back a served /uploads URL (was dead silence)", async () => {
    const out = await describeInboundMedia({ message: { imageMessage: { mimetype: "image/jpeg" } } });
    expect(out).toMatch(/http:\/\/127\.0\.0\.1:7007\/uploads\/wa-image-\d+\.jpeg/);
    expect(out).toMatch(/pass THIS to media tools/i);
    // Bytes actually landed in uploads/ (a filename the /uploads route accepts).
    const written = readdirSync(UPLOADS).filter((f) => f.startsWith("wa-image-"));
    expect(written.length).toBeGreaterThan(0);
    expect(written.every((f) => /^[a-zA-Z0-9._-]+$/.test(f))).toBe(true);
    expect(downloadMediaMessage).toHaveBeenCalledTimes(1);
  });

  it("includes the caption AND flags that an image exists (was: caption only, no hint)", async () => {
    const out = await describeInboundMedia({ message: { imageMessage: { mimetype: "image/png", caption: "look at this" } } });
    expect(out).toContain('Caption: "look at this"');
    expect(out).toMatch(/User sent a image message via WhatsApp/);
  });

  it("names the tools that read a photo, and never sends the agent to change the app", async () => {
    const out = await describeInboundMedia({ message: { imageMessage: { mimetype: "image/jpeg" } } });
    for (const tool of ["ocr", "read_video_frames", "transcribe_media"]) expect(out).toContain(tool);
    expect(out).not.toContain("self_edit");
  });

  it("handles a document, preferring the filename extension for the served path", async () => {
    const out = await describeInboundMedia({ message: { documentMessage: { mimetype: "application/pdf", fileName: "report.pdf" } } });
    expect(out).toMatch(/\/uploads\/wa-document-\d+\.pdf/);
    expect(out).toContain("report.pdf");
  });

  it("reports a download failure instead of silently dropping the message", async () => {
    downloadMediaMessage.mockRejectedValueOnce(new Error("boom"));
    const out = await describeInboundMedia({ message: { videoMessage: { mimetype: "video/mp4" } } });
    expect(out).toContain("download failed: boom");
  });
});

describe("an error in the middle of a WhatsApp batch", () => {
  beforeEach(() => { vi.useFakeTimers(); dispatchReplyToJid.mockReset().mockResolvedValue(true); });
  afterEach(() => { vi.useRealTimers(); });

  const failures: Array<[string, "onMessage" | "send" | "acknowledgement"]> = [
    ["/stop", "onMessage"], ["/stop", "send"], ["/stop", "acknowledgement"],
    ["make it blue", "onMessage"], ["make it blue", "send"], ["make it blue", "acknowledgement"],
  ];
  it.each(failures)("%s failing in its %s leaves the next message handled", async (text, where) => {
    const acknowledgeDelivery = vi.fn().mockResolvedValue(undefined);
    const onMessage = vi.fn().mockResolvedValue({ text: "ok", speakable: "ok", acknowledgeDelivery });
    if (where === "onMessage") onMessage.mockRejectedValueOnce(new Error("boom"));
    if (where === "send") dispatchReplyToJid.mockRejectedValueOnce(new Error("boom"));
    if (where === "acknowledgement") acknowledgeDelivery.mockRejectedValueOnce(new Error("boom"));
    const processedMessages = new Set<string>();
    const handler = createMessagesUpsertHandler({
      phoneNumber: "15550001", selfLid: "owner", allowedNumbers: new Set(), processedMessages,
      processingLock: new Set(["15550001"]),
      sock: { readMessages: vi.fn(), sendPresenceUpdate: vi.fn().mockResolvedValue(undefined) },
      onMessage, sendMessage: vi.fn().mockResolvedValue(true), sendToJid: vi.fn().mockResolvedValue(true),
      sendVoiceToJid: vi.fn().mockResolvedValue(true),
    }, null);
    const message = (id: string, conversation: string) => ({
      key: { id, remoteJid: "owner@lid", fromMe: true }, pushName: "Peter",
      message: { conversation }, messageTimestamp: Math.floor(Date.now() / 1000),
    });

    await handler({ type: "notify", messages: [message("FIRST", text), message("SECOND", "and bigger")] });

    const ids = () => onMessage.mock.calls.map(([sent]) => sent.deliveryId);
    expect(ids()).toEqual(["message:FIRST", "message:SECOND"]);
    if (where === "send") expect(acknowledgeDelivery.mock.calls).toEqual([[false], [true]]);

    // A reply that reached WhatsApp is not sent twice; anything else is retried.
    const retried = where !== "acknowledgement";
    expect(processedMessages.has("FIRST")).toBe(!retried);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ids()).toEqual(["message:FIRST", "message:SECOND", ...(retried ? ["message:FIRST"] : [])]);
  });
});

describe("WhatsApp inbound identity", () => {
  beforeEach(() => dispatchReplyToJid.mockReset());

  it("forwards the stable provider message id to the canonical inbound runner", async () => {
    const onMessage = vi.fn().mockResolvedValue(null);
    const handler = createMessagesUpsertHandler({
      phoneNumber: "15550001",
      selfLid: null,
      allowedNumbers: new Set(),
      processedMessages: new Set(),
      processingLock: new Set(),
      sock: { readMessages: vi.fn(), sendPresenceUpdate: vi.fn().mockResolvedValue(undefined) },
      onMessage,
      sendMessage: vi.fn().mockResolvedValue(true),
      sendToJid: vi.fn().mockResolvedValue(true),
      sendVoiceToJid: vi.fn().mockResolvedValue(true),
    }, null);
    await handler({ type: "notify", messages: [{
      key: { id: "ABC123", remoteJid: "15550001@s.whatsapp.net", fromMe: false },
      pushName: "Peter",
      message: { conversation: "hello" },
      messageTimestamp: Math.floor(Date.now() / 1000),
    }] });
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "wa-15550001",
      deliveryId: "message:ABC123",
    }));
  });

  it.each([true, false])("acknowledges durable reply only with WhatsApp send result %s", async (delivered) => {
    dispatchReplyToJid.mockResolvedValue(delivered);
    const acknowledgeDelivery = vi.fn().mockResolvedValue(undefined);
    const handler = createMessagesUpsertHandler({
      phoneNumber: "15550001",
      selfLid: null,
      allowedNumbers: new Set(),
      processedMessages: new Set(),
      processingLock: new Set(),
      sock: { readMessages: vi.fn(), sendPresenceUpdate: vi.fn().mockResolvedValue(undefined) },
      onMessage: async () => ({ text: "wire", speakable: "raw", acknowledgeDelivery }),
      sendMessage: vi.fn().mockResolvedValue(true),
      sendToJid: vi.fn().mockResolvedValue(true),
      sendVoiceToJid: vi.fn().mockResolvedValue(true),
    }, null);
    await handler({ type: "notify", messages: [{
      key: { id: delivered ? "ACK1" : "ACK0", remoteJid: "15550001@s.whatsapp.net", fromMe: false },
      pushName: "Peter",
      message: { conversation: "hello" },
      messageTimestamp: Math.floor(Date.now() / 1000),
    }] });
    expect(acknowledgeDelivery).toHaveBeenCalledWith(delivered);
  });

  it("autonomously replays the same WhatsApp message id after a failed transport send", async () => {
    vi.useFakeTimers();
    dispatchReplyToJid.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const acknowledgeDelivery = vi.fn().mockResolvedValue(undefined);
    const onMessage = vi.fn().mockResolvedValue({ text: "wire", speakable: "raw", acknowledgeDelivery });
    const processedMessages = new Set<string>();
    const handler = createMessagesUpsertHandler({
      phoneNumber: "15550001", selfLid: null, allowedNumbers: new Set(), processedMessages,
      processingLock: new Set(), sock: { readMessages: vi.fn(), sendPresenceUpdate: vi.fn().mockResolvedValue(undefined) },
      onMessage, sendMessage: vi.fn().mockResolvedValue(true), sendToJid: vi.fn().mockResolvedValue(true),
      sendVoiceToJid: vi.fn().mockResolvedValue(true),
    }, null);
    const event = { type: "notify", messages: [{
      key: { id: "RETRY1", remoteJid: "15550001@s.whatsapp.net", fromMe: false }, pushName: "Peter",
      message: { conversation: "hello" }, messageTimestamp: Math.floor(Date.now() / 1000),
    }] };
    await handler(event);
    expect(processedMessages.has("RETRY1")).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onMessage).toHaveBeenCalledTimes(2);
    expect(acknowledgeDelivery.mock.calls).toEqual([[false], [true]]);
    expect(onMessage.mock.calls[0][0].deliveryFingerprint).toBe(onMessage.mock.calls[1][0].deliveryFingerprint);
    vi.useRealTimers();
  });

  it("retries a failed steering acknowledgement without dropping the provider id", async () => {
    vi.useFakeTimers();
    dispatchReplyToJid.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const acknowledgeDelivery = vi.fn().mockResolvedValue(undefined);
    const onMessage = vi.fn().mockResolvedValue({ text: "steered", speakable: "steered", acknowledgeDelivery });
    const processedMessages = new Set<string>();
    const handler = createMessagesUpsertHandler({
      phoneNumber: "15550001", selfLid: "owner", allowedNumbers: new Set(), processedMessages,
      processingLock: new Set(["15550001"]),
      sock: { readMessages: vi.fn(), sendPresenceUpdate: vi.fn().mockResolvedValue(undefined) },
      onMessage, sendMessage: vi.fn().mockResolvedValue(true), sendToJid: vi.fn().mockResolvedValue(true),
      sendVoiceToJid: vi.fn().mockResolvedValue(true),
    }, null);
    const event = { type: "notify", messages: [{
      key: { id: "STEER1", remoteJid: "owner@lid", fromMe: true }, pushName: "Peter",
      message: { conversation: "make it blue" }, messageTimestamp: Math.floor(Date.now() / 1000),
    }] };
    await handler(event);
    expect(processedMessages.has("STEER1")).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onMessage).toHaveBeenCalledTimes(2);
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
      intent: "steer", deliveryId: "message:STEER1", deliveryTarget: "owner@lid",
    }));
    expect(acknowledgeDelivery.mock.calls).toEqual([[false], [true]]);
    vi.useRealTimers();
  });

  it.each([
    ["/st\u200Bop", "/stop"], ["/ca\u202Encel", "/cancel"], ["/st\u2028op", "/stop"],
    ["/ca\u2029ncel", "/cancel"], ["/st\u202Fop", "/stop"], ["/st\u200Cop", "/stop"],
    ["/ca\u200Dncel", "/cancel"],
  ])(
    "routes hidden-format control %s before active-turn steering with durable identity",
    async (text, command) => {
      dispatchReplyToJid.mockResolvedValue(true);
      const onMessage = vi.fn().mockResolvedValue({ text: "stopped", speakable: "stopped" });
      const handler = createMessagesUpsertHandler({
        phoneNumber: "15550001", selfLid: "owner", allowedNumbers: new Set(), processedMessages: new Set(),
        processingLock: new Set(["15550001"]),
        sock: { readMessages: vi.fn(), sendPresenceUpdate: vi.fn().mockResolvedValue(undefined) },
        onMessage, sendMessage: vi.fn().mockResolvedValue(true), sendToJid: vi.fn().mockResolvedValue(true),
        sendVoiceToJid: vi.fn().mockResolvedValue(true),
      }, null);

      await handler({ type: "notify", messages: [{
        key: { id: `CONTROL-${text.length}`, remoteJid: "owner@lid", fromMe: true }, pushName: "Peter",
        message: { conversation: text }, messageTimestamp: Math.floor(Date.now() / 1000),
      }] });

      expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
        text: command,
        deliveryTarget: "owner@lid",
      }));
      expect(onMessage.mock.calls[0][0]).not.toHaveProperty("intent");
    },
  );

  it("preserves separators, narrow no-break spaces, and joiners in ordinary steering", async () => {
    const text = "line one\u2028line two\u2029paragraph\u202Fspace\u200Cjoin\u200Dword\u2060join";
    const onMessage = vi.fn().mockResolvedValue(null);
    const handler = createMessagesUpsertHandler({
      phoneNumber: "15550001", selfLid: "owner", allowedNumbers: new Set(), processedMessages: new Set(),
      processingLock: new Set(["15550001"]),
      sock: { readMessages: vi.fn(), sendPresenceUpdate: vi.fn().mockResolvedValue(undefined) },
      onMessage, sendMessage: vi.fn().mockResolvedValue(true), sendToJid: vi.fn().mockResolvedValue(true),
      sendVoiceToJid: vi.fn().mockResolvedValue(true),
    }, null);

    await handler({ type: "notify", messages: [{
      key: { id: "UNICODE1", remoteJid: "owner@lid", fromMe: true }, pushName: "Peter",
      message: { conversation: text }, messageTimestamp: Math.floor(Date.now() / 1000),
    }] });

    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ text, intent: "steer" }));
  });

  it("keeps a sentence containing a hidden-format control word as ordinary steering", async () => {
    const text = "please /st\u200Bop after this step";
    const onMessage = vi.fn().mockResolvedValue(null);
    const handler = createMessagesUpsertHandler({
      phoneNumber: "15550001", selfLid: "owner", allowedNumbers: new Set(), processedMessages: new Set(),
      processingLock: new Set(["15550001"]),
      sock: { readMessages: vi.fn(), sendPresenceUpdate: vi.fn().mockResolvedValue(undefined) },
      onMessage, sendMessage: vi.fn().mockResolvedValue(true), sendToJid: vi.fn().mockResolvedValue(true),
      sendVoiceToJid: vi.fn().mockResolvedValue(true),
    }, null);

    await handler({ type: "notify", messages: [{
      key: { id: "EXACT1", remoteJid: "owner@lid", fromMe: true }, pushName: "Peter",
      message: { conversation: text }, messageTimestamp: Math.floor(Date.now() / 1000),
    }] });

    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
      text: "please /stop after this step", intent: "steer",
    }));
  });
});
