import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { checkpointBridgeMedia, discardBridgeMedia, readBridgeMedia } from "../bridge-media-queue.js";
import { opIdsWhere, warmOpIndex } from "../ops/op-index.js";
import { inboundDeliveryOpIds } from "./inbound-delivery-store.js";
import { imageIsTextBearing } from "../tools/shared/image-binary-meta.js";
import { holdsWhatItsNameSays } from "../tools/shared/staged-name.js";
import { judgeUserChannelEgress } from "../net/egress-user-channel.js";
import { checkAttachmentPaths } from "../tools/http-egress-guard.js";
import type { WhatsAppBridge } from "../whatsapp-bridge/index.js";
import type { TelegramBridge } from "../telegram-bridge/index.js";
import type { ChannelType } from "../session/router.js";
import { getMessagingBridge } from "../session/channel-registry.js";
import { createLogger } from "../logger.js";

const logger = createLogger("server.bridge-media-forward");
const IMAGE_MAX_BYTES = 10 * 1024 * 1024;

interface ForwardOptions {
  canonicalOpId: string;
  channelType: ChannelType;
  platform: string;
  from: string;
  deliveryTarget?: string;
  sessionKey: string;
  getWhatsappBridge: () => WhatsAppBridge;
  getTelegramBridge: () => TelegramBridge;
}

const MB = 1024 * 1024;

/** How one channel takes media, addressed to the person the run answers. */
interface ChannelMedia {
  text: (text: string) => Promise<boolean>;
  image: (image: Buffer) => Promise<boolean>;
  video: (video: Buffer) => Promise<boolean>;
  maxVideoBytes: number;
}

/** WhatsApp is addressed by the thread the message came from; the bot
 *  channels by the sender, whose DM the bridge knows. A channel with no live
 *  bridge takes nothing. */
function channelMedia(opts: ForwardOptions): ChannelMedia | null {
  if (opts.channelType === "whatsapp") {
    const bridge = opts.getWhatsappBridge();
    const target = opts.deliveryTarget ?? opts.from;
    return { text: (t) => bridge.sendMessage(target, t), image: (i) => bridge.sendImage(target, i), video: (v) => bridge.sendVideo(target, v), maxVideoBytes: 16 * MB };
  }
  if (opts.channelType === "telegram") {
    const bridge = opts.getTelegramBridge();
    return { text: (t) => bridge.sendMessage(opts.from, t), image: (i) => bridge.sendPhoto(opts.from, i), video: (v) => bridge.sendVideo(opts.from, v), maxVideoBytes: 50 * MB };
  }
  if (opts.channelType === "discord" || opts.channelType === "slack") {
    const bridge = getMessagingBridge(opts.channelType);
    if (!bridge) return null;
    // A Discord bot may upload 10 MB a file.
    return { text: (t) => bridge.sendMessage(opts.from, t), image: (i) => bridge.sendPhoto(opts.from, i), video: (v) => bridge.sendVideo(opts.from, v), maxVideoBytes: (opts.channelType === "discord" ? 10 : 50) * MB };
  }
  return null;
}

async function notifyMediaBlocked(opts: ForwardOptions, reason: string): Promise<void> {
  const text = `Couldn't send the attached media: ${reason}`;
  try {
    await channelMedia(opts)?.text(text);
  } catch (error) {
    logger.warn(`[bridge] block-notice send failed: ${(error as Error).message}`);
  }
}

async function sendImage(image: Buffer, opts: ForwardOptions): Promise<boolean> {
  const judged = judgeUserChannelEgress(opts.sessionKey, image.toString("utf8"), { scanSecrets: imageIsTextBearing(image) });
  if (judged.secretShape) {
    await notifyMediaBlocked(opts, "the outbound bytes contained a secret-shaped value");
    return true;
  }
  if (judged.canary) {
    await notifyMediaBlocked(opts, "a security tripwire flagged possible context exfiltration");
    return true;
  }
  return (await channelMedia(opts)?.image(image)) ?? true;
}

export async function forwardBridgeMedia(opts: ForwardOptions): Promise<boolean> {
  const pending = readBridgeMedia(opts.canonicalOpId);
  if (!pending) return true;
  try {
    while (pending.images.length > 0) {
      if (!(await sendImage(pending.images[0], opts))) return false;
      pending.images.shift();
      checkpointBridgeMedia(opts.canonicalOpId, pending);
    }

    const seenImages = new Set<string>();
    while (pending.imagePaths.length > 0) {
      const path = pending.imagePaths[0];
      const absolute = resolve(path);
      if (!seenImages.has(absolute)) {
        seenImages.add(absolute);
        const blocked = checkAttachmentPaths(`bridge:${opts.platform} image forward`, [absolute], undefined);
        if (blocked) {
          await notifyMediaBlocked(opts, "it was blocked by the outbound security gate");
        } else {
          let image: Buffer | null = null;
          try { image = readFileSync(absolute); }
          catch (error) { logger.warn(`[bridge:${opts.platform}] image read failed for ${path}: ${(error as Error).message}`); }
          if (image && !holdsWhatItsNameSays(absolute, image)) {
            await notifyMediaBlocked(opts, "the image changed after it was checked");
          } else if (image && image.length > IMAGE_MAX_BYTES) {
            await notifyMediaBlocked(opts, `the image is ${Math.round(image.length / 1048576)}MB, over the 10MB limit`);
          } else if (image && !(await sendImage(image, opts))) {
            return false;
          }
        }
      }
      pending.imagePaths.shift();
      checkpointBridgeMedia(opts.canonicalOpId, pending);
    }

    const maxBytes = channelMedia(opts)?.maxVideoBytes ?? 50 * MB;
    const seenVideos = new Set<string>();
    while (pending.videoPaths.length > 0) {
      const path = pending.videoPaths[0];
      const absolute = resolve(path);
      if (!seenVideos.has(absolute)) {
        seenVideos.add(absolute);
        const blocked = checkAttachmentPaths(`bridge:${opts.platform} video forward`, [absolute], undefined);
        if (blocked) {
          await notifyMediaBlocked(opts, "it was blocked by the outbound security gate");
        } else {
          let video: Buffer | null = null;
          try { video = readFileSync(absolute); }
          catch (error) { logger.warn(`[bridge:${opts.platform}] video read failed for ${path}: ${(error as Error).message}`); }
          if (video && !holdsWhatItsNameSays(absolute, video)) {
            await notifyMediaBlocked(opts, "the video changed after it was checked");
          } else if (video && video.length > maxBytes) {
            await notifyMediaBlocked(opts, `the video is ${Math.round(video.length / 1048576)}MB, over the ${Math.round(maxBytes / 1048576)}MB limit`);
          } else if (video) {
            const sent = await channelMedia(opts)?.video(video);
            if (sent === false) return false;
          }
        }
      }
      pending.videoPaths.shift();
      checkpointBridgeMedia(opts.canonicalOpId, pending);
    }
    return true;
  } catch (error) {
    logger.warn(`[bridge:${opts.platform}] media forward failed: ${(error as Error).message}`);
    return false;
  }
}

export interface UnsendableMediaSweep { dropped: number; bytes: number; failed: number }

/**
 * Remove the media queue a finished run holds that no bridge will send. Only
 * a run a WhatsApp or Telegram message started is ever sent, and it is bound
 * to that message's delivery record before it ends; such a run keeps its
 * queue, since the bridge clears it as it sends and retries a failed send.
 * Any other run's queue is a copy of media its step records already hold:
 * from 2026-07-20 every desktop, phone, agent and scheduled run queued its
 * screenshots, and nothing drained them (738 images, 118 MB, on 2026-11-29).
 */
export async function dropUnsendableBridgeMedia(): Promise<UnsendableMediaSweep> {
  const result: UnsendableMediaSweep = { dropped: 0, bytes: 0, failed: 0 };
  await warmOpIndex();
  const sentByBridge = inboundDeliveryOpIds();
  for (const id of opIdsWhere((facts) => !facts.open)) {
    if (sentByBridge.has(id)) continue;
    try {
      const bytes = discardBridgeMedia(id);
      if (bytes > 0) { result.dropped++; result.bytes += bytes; }
    } catch (error) {
      result.failed++;
      logger.warn(`[bridge-media] could not drop ${id}'s queue: ${(error as Error).message}`);
    }
    await yieldToEventLoop();
  }
  return result;
}
