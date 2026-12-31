import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { WhatsAppBridge } from "../src/whatsapp-bridge/index.js";
import { setWhatsAppBridgeInstance } from "../src/whatsapp-bridge/index.js";
import { whatsappSend } from "../src/tools/whatsapp-tools.js";
import { formatForChannel } from "../src/channel-formatter.js";
import { MP4_START } from "../src/tools/shared/media-samples.test-helper.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Seam: whatsapp_send (tool) → WhatsAppBridge (transport). Registration across
// the registry / class / action / policy is guarded by the coverage
// + orphan tests; this guards the tool's own boundary logic — most importantly
// that a proactive send is CONFINED to the owner number / allowed numbers, with
// digit-normalized matching, and defaults to self-chat.

type Sent = { to: string; text: string; image?: number; video?: number };

function stubBridge(over: Partial<{ state: string; phone: string | null; allowedNumbers: string[]; sendOk: boolean }>): { bridge: WhatsAppBridge; sent: Sent[] } {
  const sent: Sent[] = [];
  const state = over.state ?? "connected";
  const phone = over.phone === undefined ? "15551234567" : over.phone;
  const allowedNumbers = over.allowedNumbers ?? [];
  const sendOk = over.sendOk ?? true;
  const bridge = {
    getStatus: async () => ({ state, phone, qr: null, qrDataUrl: null, qrImageUrl: null, error: null, allowedNumbers, hasSavedSession: true }),
    sendMessage: async (to: string, text: string) => { sent.push({ to, text }); return sendOk; },
    sendToOwner: async (text: string) => { sent.push({ to: "OWNER_SELF", text }); return sendOk; },
    sendImage: async (to: string, image: Buffer, text = "") => { sent.push({ to, text, image: image.length }); return sendOk; },
    sendImageToOwner: async (image: Buffer, text = "") => { sent.push({ to: "OWNER_SELF", text, image: image.length }); return sendOk; },
    sendVideo: async (to: string, video: Buffer, text = "") => { sent.push({ to, text, video: video.length }); return sendOk; },
    sendVideoToOwner: async (video: Buffer, text = "") => { sent.push({ to: "OWNER_SELF", text, video: video.length }); return sendOk; },
  } as unknown as WhatsAppBridge;
  return { bridge, sent };
}

describe("whatsapp_send — boundary + confinement", () => {
  beforeEach(() => setWhatsAppBridgeInstance(null));
  afterEach(() => setWhatsAppBridgeInstance(null));

  it("errors when the bridge is not configured", async () => {
    const r = await whatsappSend.execute({ text: "hi alpha" });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/not set up|link/i);
  });

  it("errors on empty text before touching the bridge", async () => {
    const { bridge, sent } = stubBridge({});
    setWhatsAppBridgeInstance(bridge);
    const r = await whatsappSend.execute({ text: "   " });
    expect(r.isError).toBe(true);
    expect(sent).toHaveLength(0);
  });

  it("errors when the bridge is not connected", async () => {
    const { bridge } = stubBridge({ state: "disconnected" });
    setWhatsAppBridgeInstance(bridge);
    const r = await whatsappSend.execute({ text: "hi bravo" });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/not connected/i);
  });

  it("defaults to the owner's self-chat (via sendToOwner, @lid-correct), WhatsApp-formatted", async () => {
    const { bridge, sent } = stubBridge({ phone: "15551234567" });
    setWhatsAppBridgeInstance(bridge);
    const text = "Did you work out today? Don't slack!";
    const r = await whatsappSend.execute({ text });
    expect(r.isError).toBeFalsy();
    expect(sent).toEqual([{ to: "OWNER_SELF", text: formatForChannel(text, "whatsapp").join("\n\n") }]);
  });

  it("REFUSES an unauthorized number and does not send (confinement)", async () => {
    const { bridge, sent } = stubBridge({ phone: "15551234567" });
    setWhatsAppBridgeInstance(bridge);
    const r = await whatsappSend.execute({ text: "hi delta", phone: "19998887777" });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/not an authorized number/i);
    expect(sent).toHaveLength(0);
  });

  it("allows an allowed number, matching despite formatting (digits-only)", async () => {
    const { bridge, sent } = stubBridge({ phone: "15551234567", allowedNumbers: ["16505550199"] });
    setWhatsAppBridgeInstance(bridge);
    const r = await whatsappSend.execute({ text: "hi echo", phone: "+1 (650) 555-0199" });
    expect(r.isError).toBeFalsy();
    expect(sent.map((s) => s.to)).toEqual(["+1 (650) 555-0199"]);
  });

  it("skips the same text to the same number inside the window, however the number is written", async () => {
    const { bridge, sent } = stubBridge({ phone: "15551234567" });
    setWhatsAppBridgeInstance(bridge);
    expect((await whatsappSend.execute({ text: "hi foxtrot" })).isError).toBeFalsy();
    const again = await whatsappSend.execute({ text: "hi foxtrot", phone: "+1 555 123 4567" });
    expect(again.metadata).toMatchObject({ skipped: "duplicate" });
    expect(sent).toHaveLength(1);
  });

  // The phone app's chat had no way to put a picture on WhatsApp: the route the
  // agent once used was closed and this tool took text only (2026-12-16).
  it("sends a picture to the owner's self-chat, with the text as its caption", async () => {
    const { bridge, sent } = stubBridge({});
    setWhatsAppBridgeInstance(bridge);
    const dir = mkdtempSync(join(tmpdir(), "lax-wa-image-"));
    const png = join(dir, "sticker.png");
    writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]));
    const r = await whatsappSend.execute({ text: "MJ sticker", image: png });
    expect(r.isError).toBeFalsy();
    expect(sent).toEqual([{ to: "OWNER_SELF", text: formatForChannel("MJ sticker", "whatsapp").join("\n\n"), image: 12 }]);
  });

  it("refuses a file that is not a picture, sending nothing", async () => {
    const { bridge, sent } = stubBridge({});
    setWhatsAppBridgeInstance(bridge);
    const dir = mkdtempSync(join(tmpdir(), "lax-wa-image-"));
    const txt = join(dir, "notes.png");
    writeFileSync(txt, "not a picture");
    const r = await whatsappSend.execute({ text: "x", image: txt });
    expect(r.isError).toBe(true);
    expect(sent).toHaveLength(0);
  });

  it("sends a video to the owner's self-chat, with the text as its caption", async () => {
    const { bridge, sent } = stubBridge({});
    setWhatsAppBridgeInstance(bridge);
    const clip = join(mkdtempSync(join(tmpdir(), "lax-wa-video-")), "dance.mp4");
    writeFileSync(clip, Buffer.concat([MP4_START], 2048));
    const r = await whatsappSend.execute({ text: "MJ dancing", video: clip });
    expect(r.isError).toBeFalsy();
    expect(sent).toEqual([{ to: "OWNER_SELF", text: formatForChannel("MJ dancing", "whatsapp").join("\n\n"), video: 2048 }]);
  });

  it("refuses a video over WhatsApp's 16 MB, a file that is not a video, and a picture with a video", async () => {
    const { bridge, sent } = stubBridge({});
    setWhatsAppBridgeInstance(bridge);
    const dir = mkdtempSync(join(tmpdir(), "lax-wa-video-"));
    const big = join(dir, "long.mp4");
    writeFileSync(big, Buffer.alloc(17 * 1024 * 1024));
    const notes = join(dir, "notes.txt");
    writeFileSync(notes, "hello");
    const tooBig = await whatsappSend.execute({ text: "x", video: big });
    expect(tooBig.isError).toBe(true);
    expect(tooBig.content).toMatch(/16 MB/);
    expect((await whatsappSend.execute({ text: "x", video: notes })).isError).toBe(true);
    expect((await whatsappSend.execute({ text: "x", video: big, image: notes })).content).toMatch(/not both/);
    expect(sent).toHaveLength(0);
  });
});
