import type { ToolDefinition } from "../types.js";
import { getWhatsAppBridgeInstance } from "../whatsapp-bridge/index.js";
import { ownerChatSendTool, type OwnerChat } from "./owner-chat-send.js";

/** Digits-only form, matching how toJid() normalizes a number for comparison. */
function normNumber(s: string): string { return s.replace(/\D/g, ""); }

/** Authorized targets = the owner's own number (self-chat) + any explicitly
 *  allowed numbers; outside the owner's own chat a send names no one else. */
async function openWhatsApp(): Promise<OwnerChat | null> {
  const bridge = getWhatsAppBridgeInstance();
  if (!bridge) return null;
  const status = await bridge.getStatus();
  const owners = status.phone ? [status.phone] : [];
  return {
    state: status.state, error: status.error, owners, authorized: [...owners, ...status.allowedNumbers],
    // Owner self-chat must go to the @lid thread (ownerSelfJid), not
    // phone@s.whatsapp.net — otherwise it lands in a thread the owner isn't in.
    send: (target, wire, toOwner) => (toOwner ? bridge.sendToOwner(wire) : bridge.sendMessage(target, wire)),
    sendImage: (target, image, caption, toOwner) => (toOwner ? bridge.sendImageToOwner(image, caption) : bridge.sendImage(target, image, caption)),
    sendVideo: (target, video, caption, toOwner) => (toOwner ? bridge.sendVideoToOwner(video, caption) : bridge.sendVideo(target, video, caption)),
  };
}

export const whatsappSend: ToolDefinition = ownerChatSendTool({
  tool: "whatsapp_send",
  app: "WhatsApp",
  // The channel-formatter converts to WhatsApp markdown flavor; sendMessage chunks + JIDs it.
  format: "whatsapp",
  description:
    "Proactively send a WhatsApp message to the owner — a scheduled reminder, " +
    "check-in, accountability nudge, or alert. Use this to message the user on " +
    "WhatsApp OUTSIDE of replying to one of their messages (replies happen " +
    "automatically). Typical use: from a scheduled mission/cron. Sends to the " +
    "linked account's own number (self-chat) by default; pass `phone` to " +
    "message a number the owner names in their own chat (outside it, an allowed number). Requires the WhatsApp bridge " +
    "to be linked and connected (Settings → Communication → WhatsApp).",
  textHint: "Message text to send. WhatsApp markdown (*bold*, _italic_) supported.",
  target: {
    arg: "phone",
    noun: "number",
    description: "Optional. A phone number to send to. Defaults to the owner's own number (self-chat).",
    scope: "the owner's own number or an allowed number",
  },
  notSetUp: "WhatsApp is not set up. Link a device (Settings → Communication → WhatsApp, scan the QR) first.",
  connectHint: "Link/connect it in Settings → Communication → WhatsApp.",
  noOwner: "WhatsApp is connected but the linked phone number is unknown — reconnect from Settings.",
  ownerLabel: "you (self-chat)",
  normalize: normNumber,
  maxVideoMb: 16,
  open: openWhatsApp,
});

export const whatsappTools: ToolDefinition[] = [whatsappSend];
