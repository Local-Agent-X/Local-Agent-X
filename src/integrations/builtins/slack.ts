import type { IntegrationDeclaration } from "../types.js";

export const slackIntegration: IntegrationDeclaration = {
  id: "slack",
  name: "Slack",
  icon: "💬",
  description: "Send messages and list channels and members in your Slack workspace",
  category: "communication",
  authType: "bot_token",
  authInstructions: "1. Go to api.slack.com/apps\n2. Create New App → Pick features → Continue\n3. Enter an App Name, pick your workspace, click Continue until the review page, then click Create (Create Anyway if it warns about missing scopes)\n4. Go to OAuth & Permissions\n5. Under Bot Token Scopes add: chat:write, channels:read, users:read\n6. At the top of that page click Install to Workspace, then Allow\n7. Back on OAuth & Permissions, under OAuth Tokens, copy the Bot User OAuth Token (xoxb-...)\n8. In Slack, invite the app to each channel it should post in (/invite @your-app)",
  baseUrl: "https://slack.com/api",
  moneyWrites: "none",
  docsUrl: "https://api.slack.com/methods",
  credentials: [{ name: "SLACK_BOT_TOKEN" }],
  scopes: ["chat:write", "channels:read", "users:read"],
  endpoints: [
    { name: "Send Message", method: "POST", path: "/chat.postMessage", description: "Send a message to a channel", params: { channel: { type: "string", required: true, description: "Channel ID or name" }, text: { type: "string", required: true, description: "Message text" } } },
    { name: "List Channels", method: "GET", path: "/conversations.list", description: "List workspace channels", params: { types: { type: "string", description: "public_channel, private_channel" } } },
    { name: "List Users", method: "GET", path: "/users.list", description: "List workspace members" },
    { name: "Set Status", method: "POST", path: "/users.profile.set", description: "Set your status", authScope: "user", params: { profile: { type: "object", required: true, description: "Profile object with status_text and status_emoji" } } },
  ],
  headers: {},
  auth: { type: "header", header: "Authorization", value: "Bearer {{SLACK_BOT_TOKEN}}" },
  // Slack answers a bad token with HTTP 200 and `"ok": false`.
  check: { path: "/auth.test", okField: "ok" },
  enabled: true,
  installed: false,
  builtin: true,
};
