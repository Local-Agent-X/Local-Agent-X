// Regression (BR-8): when outbound media is BLOCKED after the turn ended, the
// model's "here's your video!" text has already shipped. Pre-fix, every block
// site (egress gate, secret-scan, canary, oversize) only logger.warn'd and
// continued, so the user was left waiting on media that never arrives. The fix
// sends a one-line text notice over the SAME bridge on block. These pin: a
// blocked send emits a notice (and no media), and a clean send emits no notice.

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";

// Force the secret-scan gate to trip so we exercise the block path deterministically.
const scanClean = { clean: true, findings: [] as unknown[] };
const scanState = { value: scanClean as { clean: boolean; findings: unknown[] } };
vi.mock("../security/secrets/secret-scanner.js", () => ({
  scanForSecrets: () => scanState.value,
}));
// Keep the canary tripwire quiet so it never masks/duplicates the assertion.
vi.mock("../threat/canaries.js", () => ({
  checkCanariesInPayload: () => null,
}));

import { forwardBridgeMedia } from "./bridge-media-forward.js";
import { enqueueBridgeMedia } from "../bridge-media-queue.js";
import { REAL_MEDIA } from "../tools/shared/real-media.test-helper.js";

function makeBridges() {
  const wa = { sendMessage: vi.fn().mockResolvedValue(true), sendImage: vi.fn().mockResolvedValue(true), sendVideo: vi.fn().mockResolvedValue(true) };
  const tg = { sendMessage: vi.fn().mockResolvedValue(true), sendPhoto: vi.fn().mockResolvedValue(true), sendVideo: vi.fn().mockResolvedValue(true) };
  return { wa, tg };
}

// An unknown (non-raster) payload is text-bearing, so it flows through the
// secret-scan gate we control above.
const textBearingImageB64 = Buffer.from("not-a-real-image-payload").toString("base64");

describe("forwardBridgeMedia block-notice (BR-8)", () => {
  beforeEach(() => {
    scanState.value = scanClean;
  });

  it("sends a one-line text notice over the SAME bridge when a secret-scan block drops the image", async () => {
    scanState.value = { clean: false, findings: [{}] };
    const { wa, tg } = makeBridges();
    const opId = "op-block-1";
    enqueueBridgeMedia(opId, { imageB64: [textBearingImageB64] });

    await forwardBridgeMedia({
      canonicalOpId: opId,
      channelType: "whatsapp",
      platform: "whatsapp",
      from: "user@wa",
      sessionKey: "sess-1",
      getWhatsappBridge: () => wa as never,
      getTelegramBridge: () => tg as never,
    });

    // The media itself must NOT ship...
    expect(wa.sendImage).not.toHaveBeenCalled();
    // ...but the user must be told, over the same (whatsapp) bridge.
    expect(wa.sendMessage).toHaveBeenCalledTimes(1);
    expect(wa.sendMessage.mock.calls[0][0]).toBe("user@wa");
    expect(String(wa.sendMessage.mock.calls[0][1]).toLowerCase()).toContain("couldn't send");
    // Nothing leaks onto the other bridge.
    expect(tg.sendMessage).not.toHaveBeenCalled();
  });

  it("sends no notice on a clean image forward (the send succeeds)", async () => {
    scanState.value = scanClean;
    const { wa, tg } = makeBridges();
    const opId = "op-clean-1";
    enqueueBridgeMedia(opId, { imageB64: [textBearingImageB64] });

    await forwardBridgeMedia({
      canonicalOpId: opId,
      channelType: "whatsapp",
      platform: "whatsapp",
      from: "user@wa",
      sessionKey: "sess-2",
      getWhatsappBridge: () => wa as never,
      getTelegramBridge: () => tg as never,
    });

    expect(wa.sendImage).toHaveBeenCalledTimes(1);
    expect(wa.sendMessage).not.toHaveBeenCalled();
    expect(tg.sendMessage).not.toHaveBeenCalled();
  });

  it("checkpoints each media item so retry does not resend earlier successes", async () => {
    const { wa, tg } = makeBridges();
    wa.sendImage.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const opId = "op-media-retry";
    enqueueBridgeMedia(opId, {
      imageB64: [Buffer.from("first").toString("base64"), Buffer.from("second").toString("base64")],
    });
    expect(await forwardBridgeMedia({
      canonicalOpId: opId, channelType: "whatsapp", platform: "whatsapp", from: "user@wa", sessionKey: "sess-3",
      getWhatsappBridge: () => wa as never, getTelegramBridge: () => tg as never,
    })).toBe(false);
    expect(await forwardBridgeMedia({
      canonicalOpId: opId, channelType: "whatsapp", platform: "whatsapp", from: "user@wa", sessionKey: "sess-3",
      getWhatsappBridge: () => wa as never, getTelegramBridge: () => tg as never,
    })).toBe(true);
    expect(wa.sendImage).toHaveBeenCalledTimes(3);
    expect(wa.sendImage.mock.calls.filter((call) => (call[1] as Buffer).toString() === "first")).toHaveLength(1);
  });

  it("preserves the exact WhatsApp JID for media and block notices", async () => {
    const { wa, tg } = makeBridges();
    const opId = "op-lid-media";
    enqueueBridgeMedia(opId, { imageB64: [textBearingImageB64] });
    await forwardBridgeMedia({
      canonicalOpId: opId, channelType: "whatsapp", platform: "whatsapp", from: "1555",
      deliveryTarget: "owner@lid", sessionKey: "sess-lid",
      getWhatsappBridge: () => wa as never, getTelegramBridge: () => tg as never,
    });
    expect(wa.sendImage).toHaveBeenCalledWith("owner@lid", expect.any(Buffer));

    scanState.value = { clean: false, findings: [{}] };
    enqueueBridgeMedia(`${opId}-blocked`, { imageB64: [textBearingImageB64] });
    await forwardBridgeMedia({
      canonicalOpId: `${opId}-blocked`, channelType: "whatsapp", platform: "whatsapp", from: "1555",
      deliveryTarget: "owner@lid", sessionKey: "sess-lid",
      getWhatsappBridge: () => wa as never, getTelegramBridge: () => tg as never,
    });
    expect(wa.sendMessage).toHaveBeenCalledWith("owner@lid", expect.stringContaining("Couldn't send"));
  });
});

describe("a picture or video staged in a restricted chat", () => {
  it.each([["image", "png"], ["video", "mp4"]] as const)("goes to the bridge only while it is the %s that was checked", async (kind, ext) => {
    const dir = mkdtempSync(join(tmpdir(), "lax-forward-")), bytes = REAL_MEDIA[ext];
    const path = join(dir, `checked-${createHash("sha256").update(bytes).digest("hex")}-it.${ext}`);
    try {
      for (const [holds, goes] of [[bytes, true], [Buffer.concat([bytes, Buffer.from("and more")]), false]] as const) {
        writeFileSync(path, holds);
        const { wa, tg } = makeBridges(), opId = `op-checked-${kind}-${goes}`;
        enqueueBridgeMedia(opId, kind === "image" ? { imagePath: path } : { videoPath: path });
        await forwardBridgeMedia({ canonicalOpId: opId, channelType: "whatsapp", platform: "whatsapp", from: "user@wa", sessionKey: "sess-1", getWhatsappBridge: () => wa as never, getTelegramBridge: () => tg as never });
        expect((kind === "image" ? wa.sendImage : wa.sendVideo).mock.calls.length).toBe(goes ? 1 : 0);
        if (!goes) expect(String(wa.sendMessage.mock.calls[0][1])).toContain("changed after it was checked");
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
