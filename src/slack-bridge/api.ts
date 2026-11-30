// Slack's Web API, as the bot uses it. Two tokens: the bot token (xoxb-)
// signs every call the bot makes, and the app-level token (xapp-) only opens
// the Socket Mode connection (socket.ts). Every method takes a form-encoded
// body, so all calls use one.

import { createLogger } from "../logger.js";

export const slackLog = createLogger("slack-bridge");

const API = "https://slack.com/api";

/** Slack accepts 40,000 characters, but long messages are truncated in the
 *  client; this keeps each part readable. */
export const SLACK_MESSAGE_LIMIT = 3900;

export interface SlackIdentity {
  userId: string;
  name: string;
  team: string;
}

export async function slackCall(token: string, method: string, params: Record<string, string> = {}): Promise<any> {
  const res = await fetch(`${API}/${method}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
  const data: any = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!data.ok) throw new Error(String(data.error || `HTTP ${res.status}`));
  return data;
}

export async function getBotIdentity(botToken: string): Promise<SlackIdentity> {
  const me = await slackCall(botToken, "auth.test");
  return { userId: String(me.user_id), name: String(me.user || "bot"), team: String(me.team || "") };
}

/** A fresh Socket Mode URL. Each one is good for a single connection. */
export async function openSocketUrl(appToken: string): Promise<string> {
  const opened = await slackCall(appToken, "apps.connections.open");
  return String(opened.url);
}

/** The DM channel between the bot and `userId`. */
export async function openDm(botToken: string, userId: string): Promise<string> {
  const opened = await slackCall(botToken, "conversations.open", { users: userId });
  return String(opened.channel?.id);
}

export async function postSlackMessage(botToken: string, channel: string, text: string): Promise<boolean> {
  try {
    await slackCall(botToken, "chat.postMessage", { channel, text, unfurl_links: "false" });
    return true;
  } catch (e) {
    slackLog.error(`[slack] Send failed: ${(e as Error).message}`);
    return false;
  }
}

/** Upload a file into a channel: ask for an upload URL, send the bytes, then share the file. */
export async function postSlackFile(botToken: string, channel: string, bytes: Buffer, filename: string, caption?: string): Promise<boolean> {
  try {
    const ticket = await slackCall(botToken, "files.getUploadURLExternal", { filename, length: String(bytes.length) });
    const uploaded = await fetch(String(ticket.upload_url), { method: "POST", body: new Uint8Array(bytes) });
    if (!uploaded.ok) throw new Error(`upload HTTP ${uploaded.status}`);
    await slackCall(botToken, "files.completeUploadExternal", {
      files: JSON.stringify([{ id: ticket.file_id, title: filename }]),
      channel_id: channel,
      ...(caption ? { initial_comment: caption.slice(0, SLACK_MESSAGE_LIMIT) } : {}),
    });
    return true;
  } catch (e) {
    slackLog.error(`[slack] File send failed: ${(e as Error).message}`);
    return false;
  }
}

/** Fetch a file a user shared. Slack serves them only to the bot's token, from its own host. */
export async function downloadFile(botToken: string, url: string): Promise<Buffer> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || !/(^|\.)slack(-edge)?\.com$/.test(parsed.hostname)) {
    throw new Error(`not a Slack file URL: ${parsed.hostname}`);
  }
  const res = await fetch(url, { headers: { Authorization: `Bearer ${botToken}` } });
  if (!res.ok) throw new Error(`download HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}
