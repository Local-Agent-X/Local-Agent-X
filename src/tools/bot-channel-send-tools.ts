// Proactive messages to the owner over the bot channels that came after
// Telegram (Discord, Slack): the bot DMs its owner, the one person its owner
// lock admits (messaging-bridge/owner-lock.ts), and never a server channel.
// The body is the shared owner send (owner-chat-send.ts).

import type { ToolDefinition } from "../types.js";
import { getDiscordBridgeInstance } from "../discord-bridge/index.js";
import { getSlackBridgeInstance } from "../slack-bridge/index.js";
import { botTokenOwnerChat, ownerChatSendTool } from "./owner-chat-send.js";

const proactive = (app: string, where: string): string =>
  `Proactively send a ${app} direct message to the owner — a scheduled reminder, ` +
  `check-in, accountability nudge, or alert. Use this to message the user on ` +
  `${app} OUTSIDE of replying to one of their messages (replies happen ` +
  `automatically). Typical use: from a scheduled mission/cron. Sends to the ` +
  `${where}'s owner by default; only pass user_id to target a specific ` +
  `already-authorized user. It reaches the owner's DM with the ${where} only, never a channel. ` +
  `Requires the ${app} ${where} to be connected and claimed (Settings → Communication).`;

export const discordSend: ToolDefinition = ownerChatSendTool({
  tool: "discord_send",
  app: "Discord",
  format: "discord",
  description: proactive("Discord", "bot"),
  textHint: "Message text to send. Discord markdown supported.",
  target: {
    arg: "user_id",
    noun: "user",
    description: "Optional. The Discord user ID of an authorized user. Defaults to the bot's owner.",
    scope: "the bot's owner",
  },
  notSetUp: "Discord is not set up. Save a bot token and connect the bot (Settings → Communication → Discord Bot) first.",
  connectHint: "Connect it in Settings → Communication → Discord Bot.",
  noOwner: "The Discord bot has no owner yet. Claim it in Settings → Communication → Discord Bot before the agent can message you.",
  // A Discord bot may upload 10 MB a file.
  maxVideoMb: 10,
  open: () => botTokenOwnerChat(getDiscordBridgeInstance()),
});

export const slackSend: ToolDefinition = ownerChatSendTool({
  tool: "slack_send",
  app: "Slack",
  format: "slack",
  description: proactive("Slack", "app"),
  textHint: "Message text to send. Markdown is converted to Slack's mrkdwn.",
  target: {
    arg: "user_id",
    noun: "user",
    description: "Optional. The Slack member ID (U...) of an authorized user. Defaults to the app's owner.",
    scope: "the app's owner",
  },
  notSetUp: "Slack is not set up. Save the bot and app tokens and connect the app (Settings → Communication → Slack App) first.",
  connectHint: "Connect it in Settings → Communication → Slack App.",
  noOwner: "The Slack app has no owner yet. Claim it in Settings → Communication → Slack App before the agent can message you.",
  maxVideoMb: 50,
  open: () => botTokenOwnerChat(getSlackBridgeInstance()),
});

export const botChannelSendTools: ToolDefinition[] = [discordSend, slackSend];
