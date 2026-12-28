// The Slack app as a way to talk to the agent: the owner direct-messages the
// app, the message runs as a turn in that DM's chat, and the reply comes back
// in the DM. Channel messages are ignored; the app answers DMs only, and only
// its owner's (messaging-bridge/owner-lock.ts).

import { buildMessagingSessionId } from "../session/channel-registry.js";
import { CLAIMED_REPLY, OwnerLock } from "../messaging-bridge/owner-lock.js";
import { runDmTurn, sendTextInParts, type InboundHandler } from "../messaging-bridge/dm-turn.js";
import { MAX_INBOUND_CHARS, isNetworkFailure, type BotStatus, type ConnectionState, type BotConnectResult } from "../messaging-bridge/connection.js";
import { describeFailedFile, describeInboundFile, saveInboundUpload, type StatedWords } from "../messaging-bridge/inbound-file.js";
import { SLACK_MESSAGE_LIMIT, downloadFile, getBotIdentity, slackLog, openDm, postSlackFile, postSlackMessage, type SlackIdentity } from "./api.js";
import { SlackSocketClient, type SocketDeps } from "./socket.js";

const READY_TIMEOUT_MS = 15_000;

/** A Slack user id: U or W, then letters and digits. */
export function sanitizeSlackIds(ids: string[]): Set<string> {
  return new Set(ids.map((id) => String(id).trim().toUpperCase()).filter((id) => /^[UW][A-Z0-9]{2,20}$/.test(id)));
}

export interface SlackBridgeConfig {
  dataDir: string;
  getBotToken: () => string | null;
  getAppToken: () => string | null;
  onMessage: InboundHandler;
  /** Stands in fake Socket Mode plumbing under test. */
  socket?: SocketDeps;
}

export class SlackBridge {
  private state: ConnectionState = "disconnected";
  private lastError: string | null = null;
  private bot: SlackIdentity | null = null;
  private client: SlackSocketClient | null = null;
  private readonly owner: OwnerLock;
  private readonly running = new Set<string>();
  private readonly dmChannels = new Map<string, string>();
  /** Event ids already taken, so a redelivered envelope does not run twice. */
  private readonly seen = new Set<string>();

  constructor(private readonly config: SlackBridgeConfig) {
    this.owner = new OwnerLock(config.dataDir, "slack", sanitizeSlackIds);
  }

  async connect(): Promise<BotConnectResult> {
    this.disconnect();
    const botToken = this.config.getBotToken();
    const appToken = this.config.getAppToken();
    if (!botToken) return this.fail("No SLACK_BOT_TOKEN saved. Paste the app's Bot User OAuth Token (xoxb-...).");
    if (!appToken) return this.fail("No SLACK_APP_TOKEN saved. Paste an app-level token (xapp-...) with the connections:write scope.");
    this.state = "connecting";
    this.lastError = null;
    try {
      this.bot = await getBotIdentity(botToken);
    } catch (e) {
      if (isNetworkFailure(e)) return this.fail(`Couldn't reach Slack: ${(e as Error).message}`, true);
      return this.fail(`Slack refused the bot token: ${(e as Error).message}`);
    }
    this.owner.reload();
    const ready = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), READY_TIMEOUT_MS);
      this.client = new SlackSocketClient(appToken, {
        ready: () => {
          if (this.state !== "connected") slackLog.info(`[slack] Connected as ${this.bot?.name} (${this.bot?.team})`);
          this.state = "connected";
          clearTimeout(timer);
          resolve(true);
        },
        event: (event, eventId) => void this.handleEvent(botToken, event, eventId),
        fatal: (message) => { this.fail(message); clearTimeout(timer); resolve(false); },
      }, this.config.socket);
      this.client.start();
    });
    if (!(await ready) && (this.state as ConnectionState) !== "error") return this.fail("Slack's Socket Mode did not answer in time. Is Socket Mode turned on for the app?", true);
    const now = this.state as ConnectionState;
    return now === "connected" ? { state: "connected", botName: this.bot?.name } : { state: now };
  }

  disconnect(): void {
    this.client?.stop();
    this.client = null;
    this.state = "disconnected";
    this.lastError = null;
  }

  getStatus(): BotStatus {
    return {
      state: this.state, botName: this.bot ? `${this.bot.name}${this.bot.team ? ` (${this.bot.team})` : ""}` : null,
      error: this.lastError, allowedChatIds: this.owner.ids(), claimWindowMsRemaining: this.owner.claimMsRemaining(),
    };
  }

  setAllowedChatIds(ids: string[]): string[] {
    return this.owner.set(ids);
  }

  isOwner(userId: string): boolean {
    return this.owner.has(userId);
  }

  openOwnerClaimWindow(): { ok: boolean; msRemaining: number; error?: string } {
    return this.owner.openClaim();
  }

  async sendMessage(userId: string, text: string): Promise<boolean> {
    const token = this.config.getBotToken();
    const channel = token && this.state === "connected" ? await this.dmChannel(token, userId) : null;
    return channel ? sendTextInParts(text, SLACK_MESSAGE_LIMIT, (chunk) => postSlackMessage(token!, channel, chunk)) : false;
  }

  async sendPhoto(userId: string, image: Buffer, caption?: string): Promise<boolean> {
    const token = this.config.getBotToken();
    const channel = token && this.state === "connected" ? await this.dmChannel(token, userId) : null;
    return channel ? postSlackFile(token!, channel, image, "image.png", caption) : false;
  }

  async sendVideo(userId: string, video: Buffer, caption?: string): Promise<boolean> {
    const token = this.config.getBotToken();
    const channel = token && this.state === "connected" ? await this.dmChannel(token, userId) : null;
    return channel ? postSlackFile(token!, channel, video, "video.mp4", caption) : false;
  }

  private fail(message: string, retryable = false): BotConnectResult {
    this.client?.stop();
    this.client = null;
    this.state = "error";
    this.lastError = message;
    slackLog.error(`[slack] ${message}`);
    return { state: "error", error: message, retryable };
  }

  /** Whether the user turned the chat channel on (owner-lock.ts turnedOn). */
  turnedOn(): boolean {
    return this.owner.turnedOn();
  }

  setTurnedOn(on: boolean): void {
    this.owner.setTurnedOn(on);
  }

  private async dmChannel(token: string, userId: string): Promise<string | null> {
    const known = this.dmChannels.get(userId);
    if (known) return known;
    try {
      const id = await openDm(token, userId);
      this.dmChannels.set(userId, id);
      return id;
    } catch (e) {
      slackLog.error(`[slack] Could not open a DM with ${userId}: ${(e as Error).message}`);
      return null;
    }
  }

  /** Remember an event id; false when it was taken before. Bounded so it never grows without end. */
  private firstSighting(eventId: string): boolean {
    if (this.seen.has(eventId)) return false;
    this.seen.add(eventId);
    if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value as string);
    return true;
  }

  private async handleEvent(token: string, event: any, eventId: string): Promise<void> {
    // A person's DM to the app: not a channel, not a bot (the app's own replies
    // come back as events too), not an edit or a join.
    if (event?.type !== "message" || event.channel_type !== "im" || event.bot_id) return;
    if (event.subtype && event.subtype !== "file_share") return;
    if (!this.firstSighting(eventId)) return;
    const userId = String(event.user ?? "");
    const channel = String(event.channel ?? "");
    if (!userId || !channel || userId === this.bot?.userId) return;
    this.dmChannels.set(userId, channel);
    const say = (text: string) => postSlackMessage(token, channel, text);

    const admission = this.owner.admit(userId, userId);
    if (!admission.admitted) { await say(admission.reply); return; }
    if (admission.claimed) await say(CLAIMED_REPLY);

    const { text, ...words } = await this.messageText(token, event);
    if (!text) return;
    if (text.length > MAX_INBOUND_CHARS) { await say("Message too long (max 10,000 characters)."); return; }
    slackLog.info(`[slack] ${userId}: ${text.slice(0, 80).replace(/[\x00-\x1f\x7f]/g, "")}`);

    await runDmTurn({
      channel: "slack", key: channel, onMessage: this.config.onMessage, running: this.running,
      message: {
        from: userId, name: userId, text, ...words, sessionId: buildMessagingSessionId("slack", userId),
        deliveryId: `event:${eventId}`, deliveryFingerprint: JSON.stringify({ ts: event.ts, text: event.text }),
        deliveryTarget: channel,
      },
      send: (wire, _speakable, progress) => sendTextInParts(wire, SLACK_MESSAGE_LIMIT, (chunk) => postSlackMessage(token, channel, chunk), progress),
    });
  }

  /** The message as text: what was typed, and any shared file saved and described. */
  private async messageText(token: string, event: any): Promise<{ text: string } & StatedWords> {
    const parts: string[] = [];
    if (typeof event.text === "string" && event.text.trim()) parts.push(event.text);
    const typedParts = [...parts];
    const files: any[] = Array.isArray(event.files) ? event.files : [];
    for (const file of files) {
      const mime = String(file.mimetype ?? "");
      const kind = file.subtype === "slack_audio" ? "voice" : mime.startsWith("image/") ? "photo" : mime.startsWith("video/") ? "video" : mime.startsWith("audio/") ? "audio" : "document";
      try {
        const bytes = await downloadFile(token, String(file.url_private_download || file.url_private));
        const local = saveInboundUpload(bytes, "sl", kind, String(file.filetype || String(file.name ?? "").split(".").pop() || "bin"));
        parts.push(describeInboundFile("Slack", kind, local, `${mime || "unknown"}, ${file.name || "unnamed"}, ${file.size ?? "?"} bytes`));
      } catch (e) {
        slackLog.error(`[slack] Failed to fetch ${kind}: ${(e as Error).message}`);
        parts.push(describeFailedFile("Slack", kind, (e as Error).message));
      }
    }
    return { text: parts.join("\n\n"), typedParts: typedParts.length === parts.length ? "all" : typedParts };
  }
}
