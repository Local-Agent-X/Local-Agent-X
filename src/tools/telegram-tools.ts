import type { ToolDefinition } from "../types.js";
import { getTelegramBridgeInstance } from "../telegram-bridge/index.js";
import { botTokenOwnerChat, ownerChatSendTool } from "./owner-chat-send.js";

export const telegramSend: ToolDefinition = ownerChatSendTool({
  tool: "telegram_send",
  app: "Telegram",
  // The channel-formatter MarkdownV2-escapes the text so Telegram renders it
  // correctly; bridge.sendMessage re-chunks at 4000 chars.
  format: "telegram",
  description:
    "Proactively send a Telegram message to the owner — a scheduled reminder, " +
    "check-in, accountability nudge, or alert. Use this to message the user on " +
    "Telegram OUTSIDE of replying to one of their messages (replies happen " +
    "automatically). Typical use: from a scheduled mission/cron. Sends to the " +
    "bridge's configured owner chat by default; pass chat_id to message a chat " +
    "the owner names in their own chat (outside it, an authorized chat). A bot " +
    "can only reach a chat that has messaged it. Requires the Telegram bridge to be set up " +
    "and connected (Settings → Communication → Telegram).",
  textHint: "Message text to send. Markdown supported.",
  target: {
    arg: "chat_id",
    noun: "chat",
    description: "Optional. A chat ID to send to. Defaults to the owner's configured chat(s).",
    scope: "the owner's configured chat(s)",
  },
  notSetUp: "Telegram is not set up. Add a bot token (Settings → Communication → Telegram) and connect the bridge first.",
  connectHint: "Connect it in Settings → Communication → Telegram.",
  noOwner: "No authorized Telegram chat is configured. Set your owner chat ID in Settings → Communication → Telegram before the agent can message you.",
  maxVideoMb: 50,
  open: () => botTokenOwnerChat(getTelegramBridgeInstance()),
});

export const telegramTools: ToolDefinition[] = [telegramSend];
