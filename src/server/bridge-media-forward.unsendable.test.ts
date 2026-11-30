// A finished run's media queue goes when no bridge will send it; a run a
// WhatsApp or Telegram message started keeps its queue for the bridge, and a
// run still going keeps everything.
import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Op } from "../ops/types.js";
import { writeOp } from "../ops/op-store.js";
import { opDir } from "../ops/event-log.js";
import { enqueueBridgeMedia, readBridgeMedia } from "../bridge-media-queue.js";
import { bindInboundOperation, claimInboundDelivery } from "./inbound-delivery-store.js";
import { dropUnsendableBridgeMedia } from "./bridge-media-forward.js";

function mkOp(id: string, status: Op["status"], state: string): Op {
  return {
    id, type: "chat_turn", task: "take a screenshot", contextPack: {} as Op["contextPack"],
    lane: "interactive" as Op["lane"], retryPolicy: { maxRecoveryAttempts: 3, backoffMs: [5_000] },
    ownerId: "u", visibility: "private" as Op["visibility"], status,
    createdAt: "2026-11-29T10:00:00.000Z", attemptCount: 0,
    ...(status === "running" ? {} : { completedAt: "2026-11-29T10:01:00.000Z" }),
    canonical: { state } as Op["canonical"],
  };
}

/** A run whose tools queued a screenshot, as every run did before the fix. */
function runWithQueuedShot(id: string, status: Op["status"], state: string): void {
  writeOp(mkOp(id, status, state));
  enqueueBridgeMedia(id, { imageB64: [Buffer.from(`shot of ${id}`).toString("base64")] });
}

const queueFile = (id: string) => join(opDir(id), "bridge-media.json");

describe("dropUnsendableBridgeMedia", () => {
  it("drops the queue of finished runs no bridge sends, and keeps a bridge run's and a running run's", async () => {
    runWithQueuedShot("op_desktop_done", "completed", "succeeded");
    runWithQueuedShot("op_desktop_cancelled", "cancelled", "cancelled");
    runWithQueuedShot("op_desktop_live", "running", "running");
    runWithQueuedShot("op_whatsapp_done", "completed", "succeeded");
    const delivery = claimInboundDelivery({
      channel: "whatsapp", deliveryId: "message:abc", sessionId: "whatsapp:123", text: "send me a screenshot",
    });
    if (!delivery.acquired) throw new Error(`claim refused: ${delivery.reason}`);
    expect(bindInboundOperation(delivery.claim, "op_whatsapp_done")).toBe(true);

    const first = await dropUnsendableBridgeMedia();

    expect(first.dropped).toBe(2);
    expect(first.failed).toBe(0);
    expect(first.bytes).toBeGreaterThan(0);
    expect(existsSync(queueFile("op_desktop_done"))).toBe(false);
    expect(readBridgeMedia("op_desktop_done")).toBeNull();
    expect(existsSync(queueFile("op_desktop_cancelled"))).toBe(false);
    expect(readBridgeMedia("op_desktop_live")?.images[0].toString()).toBe("shot of op_desktop_live");
    expect(readBridgeMedia("op_whatsapp_done")?.images[0].toString()).toBe("shot of op_whatsapp_done");
    expect(existsSync(queueFile("op_whatsapp_done"))).toBe(true);
    // Nothing left to drop on the next pass.
    expect(await dropUnsendableBridgeMedia()).toEqual({ dropped: 0, bytes: 0, failed: 0 });
  });
});
