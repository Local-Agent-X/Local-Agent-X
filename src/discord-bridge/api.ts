// Discord's REST API, as the bot uses it: who it is, the DM channel for a
// user, sending text and images, the typing signal, and fetching a file a
// user attached. Authorization is `Bot <token>` (the integration sends the
// same header).

import { createLogger } from "../logger.js";
import { DISCORD_USER_AGENT } from "../integrations/builtins/discord.js";

export const discordLog = createLogger("discord-bridge");

const API = "https://discord.com/api/v10";

/** Discord's own cap on one message's content. */
export const DISCORD_MESSAGE_LIMIT = 2000;

export interface DiscordUser {
  id: string;
  username: string;
  global_name?: string | null;
  bot?: boolean;
}

export class DiscordApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function call<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bot ${token}`, "User-Agent": DISCORD_USER_AGENT, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({})) as T & { message?: string };
  if (!res.ok) throw new DiscordApiError(res.status, data.message || `HTTP ${res.status}`);
  return data;
}

export function getBotUser(token: string): Promise<DiscordUser> {
  return call<DiscordUser>(token, "GET", "/users/@me");
}

/** The application the bot belongs to: its id is the client id an invite
 *  link names. */
export async function getApplicationId(token: string): Promise<string> {
  const app = await call<{ id: string }>(token, "GET", "/oauth2/applications/@me");
  return String(app.id);
}

/** Whether the bot is in at least one server. Discord lets a user DM a bot
 *  only when they share a server with it. */
export async function isInAnyServer(token: string): Promise<boolean> {
  const guilds = await call<unknown[]>(token, "GET", "/users/@me/guilds?limit=1");
  return Array.isArray(guilds) && guilds.length > 0;
}

/** The DM channel between the bot and `userId`, opened if it is not yet. */
export async function openDmChannel(token: string, userId: string): Promise<string> {
  const channel = await call<{ id: string }>(token, "POST", "/users/@me/channels", { recipient_id: userId });
  return channel.id;
}

export async function postDiscordMessage(token: string, channelId: string, content: string): Promise<boolean> {
  try {
    // A reply never pings anyone it names: the content came from a model.
    await call(token, "POST", `/channels/${channelId}/messages`, { content, allowed_mentions: { parse: [] } });
    return true;
  } catch (e) {
    discordLog.error(`[discord] Send failed: ${(e as Error).message}`);
    return false;
  }
}

/** Upload a file into a channel (an image or a video the agent made). */
export async function postDiscordFile(token: string, channelId: string, bytes: Buffer, filename: string, mime: string, caption?: string): Promise<boolean> {
  try {
    const form = new FormData();
    form.append("payload_json", JSON.stringify({ content: caption?.slice(0, DISCORD_MESSAGE_LIMIT) ?? "", allowed_mentions: { parse: [] } }));
    form.append("files[0]", new Blob([new Uint8Array(bytes)], { type: mime }), filename);
    const res = await fetch(`${API}/channels/${channelId}/messages`, { method: "POST", headers: { Authorization: `Bot ${token}`, "User-Agent": DISCORD_USER_AGENT }, body: form });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return true;
  } catch (e) {
    discordLog.error(`[discord] File send failed: ${(e as Error).message}`);
    return false;
  }
}

/** Shows "typing..." for about 10 seconds. */
export function triggerTyping(token: string, channelId: string): Promise<unknown> {
  return call(token, "POST", `/channels/${channelId}/typing`);
}

/** Fetch an attachment a user sent. Discord serves them from its CDN by a signed URL. */
export async function downloadAttachment(url: string): Promise<Buffer> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || !/(^|\.)discord(app)?\.(com|net)$/.test(parsed.hostname)) {
    throw new Error(`not a Discord attachment URL: ${parsed.hostname}`);
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}
