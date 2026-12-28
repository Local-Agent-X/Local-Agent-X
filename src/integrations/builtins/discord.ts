import type { IntegrationDeclaration } from "../types.js";

/** The User-Agent Discord requires from an API client. It answers a browser
 *  one with 403 "internal network error" (code 40333) on sending, channel and
 *  reaction routes (docs/reference#user-agent). The chat bot sends it too
 *  (discord-bridge/api.ts). */
export const DISCORD_USER_AGENT = "DiscordBot (https://github.com/Local-Agent-X/Local-Agent-X, 1.0)";

export const discordIntegration: IntegrationDeclaration = {
  id: "discord",
  name: "Discord",
  icon: "🎮",
  description: "Send messages, manage servers, and interact with Discord communities",
  category: "communication",
  authType: "bot_token",
  authInstructions: "1. Go to discord.com/developers/applications\n2. Create New Application\n3. Go to Bot tab → Reset Token\n4. Copy the bot token\n5. Go to OAuth2 → URL Generator → Select 'bot' scope\n6. Add bot to your server with the generated URL",
  baseUrl: "https://discord.com/api/v10",
  moneyWrites: "none",
  docsUrl: "https://discord.com/developers/docs/reference",
  credentials: [{ name: "DISCORD_BOT_TOKEN" }],
  endpoints: [
    { name: "Send Message", method: "POST", path: "/channels/{channel_id}/messages", description: "Send a message to a channel", params: { content: { type: "string", required: true, description: "Message content" } } },
    { name: "List Guilds", method: "GET", path: "/users/@me/guilds", description: "List servers the bot is in" },
    { name: "List Channels", method: "GET", path: "/guilds/{guild_id}/channels", description: "List channels in a server" },
    { name: "Get User", method: "GET", path: "/users/@me", description: "Get bot user info" },
    { name: "Create Reaction", method: "PUT", path: "/channels/{channel_id}/messages/{message_id}/reactions/{emoji}/@me", description: "Add a reaction to a message" },
  ],
  headers: { "User-Agent": DISCORD_USER_AGENT },
  // Discord takes a bot token only as `Bot <token>`; as `Bearer` it answers 401.
  auth: { type: "header", header: "Authorization", value: "Bot {{DISCORD_BOT_TOKEN}}" },
  check: { path: "/users/@me" },
  enabled: true,
  installed: false,
  builtin: true,
};
