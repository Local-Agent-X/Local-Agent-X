// What is left to set up a bot channel, in one sentence the agent can relay.
// The status route carries it (routes/bridges/bot-channels.ts), so the agent
// helping a user reads the facts instead of guessing at the steps: a friend's
// agent told them to "DM the bot" for an hour while the bot was in no server
// and could not be messaged (2026-12-15). Connecting and claiming stay the
// user's in Settings; the links are theirs to open in their own browser.

import type { BotStatus } from "./connection.js";

export function botChannelNextStep(displayName: string, status: BotStatus, hasToken: boolean): string {
  const place = `Settings → Communication → ${displayName}`;
  if (status.state === "connecting") return `${displayName} is connecting; check again in a few seconds.`;
  if (status.state === "error") return `Connecting failed (${status.error ?? "no reason given"}). The user fixes the token if it was refused, then clicks Connect in ${place}.`;
  if (status.state !== "connected") {
    return hasToken ? `The token is saved; the user clicks Connect in ${place}.` : `The user pastes the bot token in ${place} and clicks Connect (the panel's steps say where to get one).`;
  }
  if (status.inServer === false) {
    return `The bot is in no server, so nobody can message it. The user opens addUrl in their own browser and adds the bot to a server they are in; if Discord asks them to log in without a password at hand, "Log in with QR Code" works with the Discord phone app.`;
  }
  if (status.allowedChatIds.length === 0) {
    const chat = status.chatUrl ? " (chatUrl opens the chat)" : "";
    return status.claimWindowMsRemaining > 0
      ? `The claim window is open for ${Math.ceil(status.claimWindowMsRemaining / 1000)}s: the user sends the bot a message now${chat}.`
      : `No owner yet. The user clicks Claim ownership in ${place}, then sends the bot a message within 2 minutes${chat}.`;
  }
  return "Set up: the bot answers its owner only.";
}
