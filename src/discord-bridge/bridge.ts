// The Discord bot as a way to talk to the agent: the owner direct-messages
// the bot, the message runs as a turn in that DM's chat, and the reply comes
// back in the DM. Server channels are ignored; the bot answers DMs only, and
// only its owner's (messaging-bridge/owner-lock.ts).

import { buildMessagingSessionId } from "../session/channel-registry.js";
import { transcribeOggBuffer } from "../bridge-voice/index.js";
import { CLAIMED_REPLY, OwnerLock } from "../messaging-bridge/owner-lock.js";
import { runDmTurn, sendTextInParts, type InboundHandler } from "../messaging-bridge/dm-turn.js";
import { MAX_INBOUND_CHARS, isNetworkFailure, type BotStatus, type ConnectionState, type BotConnectResult } from "../messaging-bridge/connection.js";
import { describeFailedFile, describeInboundFile, saveInboundUpload, type StatedWords } from "../messaging-bridge/inbound-file.js";
import {
  DISCORD_MESSAGE_LIMIT, DiscordApiError, downloadAttachment, getApplicationId, getBotUser, discordLog, isInAnyServer, openDmChannel,
  postDiscordFile, postDiscordMessage, triggerTyping, type DiscordUser,
} from "./api.js";
import { DiscordGateway, type GatewaySocket } from "./gateway.js";

const IS_VOICE_MESSAGE = 1 << 13;
const READY_TIMEOUT_MS = 15_000;
/** How long a "is the bot in a server" answer is reused while Settings polls. */
const SERVERS_RECHECK_MS = 10_000;

/** The link that adds the bot to a server the user picks. No permissions are
 *  asked for: the bot only answers direct messages. */
export function discordInviteUrl(applicationId: string): string {
  return `https://discord.com/oauth2/authorize?client_id=${applicationId}&scope=bot&permissions=0`;
}

/** A Discord user id: a snowflake, 15 to 21 digits. */
export function sanitizeDiscordIds(ids: string[]): Set<string> {
  return new Set(ids.map((id) => String(id).trim()).filter((id) => /^\d{15,21}$/.test(id)));
}

export interface DiscordBridgeConfig {
  dataDir: string;
  getToken: () => string | null;
  onMessage: InboundHandler;
  /** Stands in a fake gateway socket under test. */
  openSocket?: (url: string) => GatewaySocket;
}

export class DiscordBridge {
  private state: ConnectionState = "disconnected";
  private lastError: string | null = null;
  private bot: DiscordUser | null = null;
  /** The application's id, for the invite link; the bot's own id stands in
   *  until it is known (they are the same for any bot made since 2016). */
  private applicationId: string | null = null;
  private inServer: boolean | null = null;
  private serversCheckedAt = 0;
  private gateway: DiscordGateway | null = null;
  private readonly owner: OwnerLock;
  private readonly running = new Set<string>();
  /** User id to DM channel id, learned from inbound messages or opened on demand. */
  private readonly dmChannels = new Map<string, string>();

  constructor(private readonly config: DiscordBridgeConfig) {
    this.owner = new OwnerLock(config.dataDir, "discord", sanitizeDiscordIds);
  }

  /** Check the token, then open the gateway and wait for it to sign in. */
  async connect(): Promise<BotConnectResult> {
    this.disconnect();
    const token = this.config.getToken();
    if (!token) return this.fail("No DISCORD_BOT_TOKEN saved. Create a bot in the Discord Developer Portal and paste its token.");
    this.state = "connecting";
    this.lastError = null;
    try {
      this.bot = await getBotUser(token);
    } catch (e) {
      const unanswered = isNetworkFailure(e) || (e instanceof DiscordApiError && e.status >= 500);
      if (unanswered) return this.fail(`Couldn't reach Discord: ${(e as Error).message}`, true);
      return this.fail(`Discord refused the token: ${(e as Error).message}`);
    }
    void this.learnReach(token);
    this.owner.reload();
    const ready = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), READY_TIMEOUT_MS);
      this.gateway = new DiscordGateway(token, {
        ready: (user) => {
          this.bot = user;
          this.state = "connected";
          discordLog.info(`[discord] Connected as ${user.username}`);
          clearTimeout(timer);
          resolve(true);
        },
        dispatch: (type, data) => { if (type === "MESSAGE_CREATE") void this.handleMessage(token, data); },
        fatal: (message) => { this.fail(message); clearTimeout(timer); resolve(false); },
      }, this.config.openSocket);
      this.gateway.start();
    });
    if (!(await ready) && (this.state as ConnectionState) !== "error") return this.fail("Discord's gateway did not answer in time. Check the connection and try again.", true);
    const now = this.state as ConnectionState;
    return now === "connected" ? { state: "connected", botName: this.botName() ?? undefined } : { state: now };
  }

  disconnect(): void {
    this.gateway?.stop();
    this.gateway = null;
    this.state = "disconnected";
    this.lastError = null;
  }

  getStatus(): BotStatus {
    const id = this.applicationId ?? this.bot?.id ?? null;
    if (this.state === "connected" && Date.now() - this.serversCheckedAt > SERVERS_RECHECK_MS) void this.checkServers();
    return {
      state: this.state, botName: this.botName(), error: this.lastError,
      allowedChatIds: this.owner.ids(), claimWindowMsRemaining: this.owner.claimMsRemaining(),
      addUrl: id ? discordInviteUrl(id) : null,
      chatUrl: this.bot ? `https://discord.com/users/${this.bot.id}` : null,
      inServer: this.inServer,
    };
  }

  /** Whether the user turned the chat channel on (owner-lock.ts turnedOn). */
  turnedOn(): boolean {
    return this.owner.turnedOn();
  }

  setTurnedOn(on: boolean): void {
    this.owner.setTurnedOn(on);
  }

  /** The application's id and whether the bot is in a server yet: what the
   *  Settings panel needs to show the user how to reach their bot. */
  private async learnReach(token: string): Promise<void> {
    try {
      this.applicationId = await getApplicationId(token);
    } catch (e) {
      discordLog.warn(`[discord] Could not read the application's id: ${(e as Error).message}`);
    }
    await this.checkServers();
  }

  private async checkServers(): Promise<void> {
    const token = this.config.getToken();
    if (!token) return;
    this.serversCheckedAt = Date.now();
    try {
      this.inServer = await isInAnyServer(token);
    } catch (e) {
      discordLog.warn(`[discord] Could not list the bot's servers: ${(e as Error).message}`);
    }
  }

  setAllowedChatIds(ids: string[]): string[] {
    return this.owner.set(ids);
  }

  /** A DM is one person, so the owner's id is the whole test. */
  isOwner(userId: string): boolean {
    return this.owner.has(userId);
  }

  openOwnerClaimWindow(): { ok: boolean; msRemaining: number; error?: string } {
    return this.owner.openClaim();
  }

  /** Message a user (the owner) in the bot's DM with them. */
  async sendMessage(userId: string, text: string): Promise<boolean> {
    const token = this.config.getToken();
    const channel = token && this.state === "connected" ? await this.dmChannel(token, userId) : null;
    return channel ? sendTextInParts(text, DISCORD_MESSAGE_LIMIT, (chunk) => postDiscordMessage(token!, channel, chunk)) : false;
  }

  async sendPhoto(userId: string, image: Buffer, caption?: string): Promise<boolean> {
    const token = this.config.getToken();
    const channel = token && this.state === "connected" ? await this.dmChannel(token, userId) : null;
    return channel ? postDiscordFile(token!, channel, image, "image.png", "image/png", caption) : false;
  }

  async sendVideo(userId: string, video: Buffer, caption?: string): Promise<boolean> {
    const token = this.config.getToken();
    const channel = token && this.state === "connected" ? await this.dmChannel(token, userId) : null;
    return channel ? postDiscordFile(token!, channel, video, "video.mp4", "video/mp4", caption) : false;
  }

  private botName(): string | null {
    return this.bot ? (this.bot.global_name || this.bot.username) : null;
  }

  private fail(message: string, retryable = false): BotConnectResult {
    this.gateway?.stop();
    this.gateway = null;
    this.state = "error";
    this.lastError = message;
    discordLog.error(`[discord] ${message}`);
    return { state: "error", error: message, retryable };
  }

  private async dmChannel(token: string, userId: string): Promise<string | null> {
    const known = this.dmChannels.get(userId);
    if (known) return known;
    try {
      const id = await openDmChannel(token, userId);
      this.dmChannels.set(userId, id);
      return id;
    } catch (e) {
      discordLog.error(`[discord] Could not open a DM with ${userId}: ${(e as Error).message}`);
      return null;
    }
  }

  private async handleMessage(token: string, msg: any): Promise<void> {
    // DMs only, and never the bot's own messages or another bot's.
    if (!msg || msg.guild_id || msg.author?.bot || msg.author?.id === this.bot?.id) return;
    const userId = String(msg.author?.id ?? "");
    const channelId = String(msg.channel_id ?? "");
    if (!userId || !channelId) return;
    this.dmChannels.set(userId, channelId);
    const name = String(msg.author?.global_name || msg.author?.username || userId);
    const say = (text: string) => postDiscordMessage(token, channelId, text);

    const admission = this.owner.admit(userId, name);
    if (!admission.admitted) { await say(admission.reply); return; }
    if (admission.claimed) await say(CLAIMED_REPLY);

    const { text, ...words } = await this.messageText(msg);
    if (!text) return;
    if (text.length > MAX_INBOUND_CHARS) { await say("Message too long (max 10,000 characters)."); return; }
    discordLog.info(`[discord] ${name.replace(/[\x00-\x1f\x7f]/g, "")} (${userId}): ${text.slice(0, 80).replace(/[\x00-\x1f\x7f]/g, "")}`);

    await runDmTurn({
      channel: "discord", key: channelId, onMessage: this.config.onMessage, running: this.running,
      message: {
        from: userId, name, text, ...words, sessionId: buildMessagingSessionId("discord", userId),
        deliveryId: `message:${String(msg.id)}`, deliveryFingerprint: JSON.stringify({ id: msg.id, content: msg.content }),
        deliveryTarget: channelId,
      },
      send: (wire, _speakable, progress) => sendTextInParts(wire, DISCORD_MESSAGE_LIMIT, (chunk) => postDiscordMessage(token, channelId, chunk), progress),
      // Discord's typing signal lasts about 10 seconds.
      typing: { send: () => triggerTyping(token, channelId), everyMs: 8000 },
    });
  }

  /** The message as text: what was typed, a voice message transcribed, and any file described. */
  private async messageText(msg: any): Promise<{ text: string } & StatedWords> {
    const parts: string[] = [];
    if (typeof msg.content === "string" && msg.content.trim()) parts.push(msg.content);
    const typedParts = [...parts];
    let transcribed = false;
    const attachments: any[] = Array.isArray(msg.attachments) ? msg.attachments : [];
    for (const file of attachments) {
      const voice = (Number(msg.flags) & IS_VOICE_MESSAGE) !== 0 && String(file.content_type ?? "").startsWith("audio/ogg");
      const kind = voice ? "voice" : kindOf(String(file.content_type ?? ""));
      try {
        const bytes = await downloadAttachment(String(file.url));
        if (voice) {
          const heard = (await transcribeOggBuffer(bytes))?.trim();
          if (heard) { parts.push(heard); typedParts.push(heard); transcribed = true; continue; }
        }
        const ext = String(file.filename ?? "").split(".").pop() || "bin";
        const local = saveInboundUpload(bytes, "dc", kind, ext);
        parts.push(describeInboundFile("Discord", kind, local, `${file.content_type || "unknown"}, ${file.filename || "unnamed"}, ${file.size ?? "?"} bytes`));
      } catch (e) {
        discordLog.error(`[discord] Failed to fetch ${kind}: ${(e as Error).message}`);
        parts.push(describeFailedFile("Discord", kind, (e as Error).message));
      }
    }
    return { text: parts.join("\n\n"), typedParts: typedParts.length === parts.length ? "all" : typedParts, ...(transcribed ? { heard: true } : {}) };
  }
}

function kindOf(contentType: string): string {
  if (contentType.startsWith("image/")) return "photo";
  if (contentType.startsWith("video/")) return "video";
  if (contentType.startsWith("audio/")) return "audio";
  return "document";
}
