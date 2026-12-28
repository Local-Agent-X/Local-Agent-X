import { buildMessagingSessionId } from "../session/channel-registry.js";

import { sanitizeChatIds } from "./allowed-chats.js";
import { CLAIMED_REPLY, OwnerLock } from "../messaging-bridge/owner-lock.js";
import { captionWords, type StatedWords } from "../messaging-bridge/inbound-file.js";
import { runDmTurn } from "../messaging-bridge/dm-turn.js";
import { backoffDelay, isNetworkFailure, type BotStatus, type BotConnectResult } from "../messaging-bridge/connection.js";

import { apiCall, sendMessage, sendVoice, sendPhoto, sendVideo } from "./api.js";
import { describeNonTextMessage, dispatchReply, transcribeInboundVoice } from "./inbound.js";
import {
  _voiceMirrorForChat,
  type ConnectionState,
  telegramLogger,
  type TelegramBridgeConfig,
  type TelegramUser,
} from "./types.js";

/** The poll's backoff: the shared bot-channel backoff, where only a 401 is terminal. */
export const pollBackoffDelay = backoffDelay;

export class TelegramBridge {
  private dataDir: string;
  private getToken: () => string | null;
  private onMessage: TelegramBridgeConfig["onMessage"];
  private state: ConnectionState = "disconnected";
  private botUser: TelegramUser | null = null;
  private lastError: string | null = null;
  private pollAbort: AbortController | null = null;
  private polling = false;
  private offset = 0;
  private running = new Set<string>();
  private pendingUpdates = new Map<number, { done: boolean; delivered: boolean }>();
  private pendingUpdateOrder: number[] = [];
  /** The bot `offset` and the pending updates belong to. Another bot's ids mean nothing here. */
  private positionBotId: number | null = null;
  private owner: OwnerLock;

  constructor(config: TelegramBridgeConfig) {
    this.dataDir = config.dataDir;
    this.getToken = config.getToken;
    this.onMessage = config.onMessage;
    this.owner = new OwnerLock(this.dataDir, "telegram", sanitizeChatIds);
  }

  /** Connect: validate token via getMe, start long polling */
  async connect(): Promise<BotConnectResult> {
    // Always stop any existing poll before (re)connecting — prevents duplicate pollers
    this.stopPolling();

    const token = this.getToken();
    if (!token) {
      this.state = "error";
      this.lastError = "No TELEGRAM_BOT_TOKEN configured. Create a bot with @BotFather and save the token.";
      return { state: "error", error: this.lastError };
    }

    this.state = "connecting";
    this.lastError = null;

    try {
      const me = await apiCall(token, "getMe");
      if (!me.ok) throw new Error(me.description || "Invalid bot token");
      this.botUser = me.result;

      // Re-load allowed chats in case config was updated while disconnected
      this.owner.reload();

      this.state = "connected";
      telegramLogger.info(`[telegram] Connected as @${this.botUser!.username} (${this.botUser!.first_name})`);
      this.startPolling(token, me.result.id);
      return { state: "connected", botUsername: this.botUser!.username, botName: this.botUser!.first_name };
    } catch (e) {
      this.state = "error";
      this.lastError = (e as Error).message;
      telegramLogger.error("[telegram] Connect failed:", this.lastError);
      return { state: "error", error: this.lastError ?? undefined, retryable: isNetworkFailure(e) };
    }
  }

  /** Disconnect: stop polling */
  disconnect(): void {
    this.stopPolling();
    this.state = "disconnected";
    this.botUser = null;
    this.lastError = null;
    telegramLogger.info("[telegram] Disconnected");
  }

  /** Send a text message to a Telegram chat */
  async sendMessage(chatId: string, text: string): Promise<boolean> {
    const token = this.getToken();
    if (!token || this.state !== "connected") return false;
    return sendMessage(token, chatId, text);
  }

  /** Send an OGG/Opus buffer as a Telegram voice note (rendered as a
   *  playable bubble in chat, not an attached file). */
  async sendVoice(chatId: string, ogg: Buffer): Promise<boolean> {
    const token = this.getToken();
    if (!token || this.state !== "connected") return false;
    return sendVoice(token, chatId, ogg);
  }

  /** Send a photo (buffer) with optional caption. */
  async sendPhoto(chatId: string, image: Buffer, caption?: string): Promise<boolean> {
    const token = this.getToken();
    if (!token || this.state !== "connected") return false;
    return sendPhoto(token, chatId, image, caption);
  }

  /** Send a video (buffer) with optional caption. */
  async sendVideo(chatId: string, video: Buffer, caption?: string): Promise<boolean> {
    const token = this.getToken();
    if (!token || this.state !== "connected") return false;
    return sendVideo(token, chatId, video, caption);
  }

  /** Get current status */
  getStatus(): BotStatus & { botUsername: string | null } {
    return {
      state: this.state,
      botUsername: this.botUser?.username || null,
      botName: this.botUser?.first_name || null,
      error: this.lastError,
      allowedChatIds: this.owner.ids(),
      claimWindowMsRemaining: this.owner.claimMsRemaining(),
      chatUrl: this.botUser?.username ? `https://t.me/${this.botUser.username}` : null,
    };
  }

  /** Whether the user turned the chat channel on (owner-lock.ts turnedOn). */
  turnedOn(): boolean {
    return this.owner.turnedOn();
  }

  setTurnedOn(on: boolean): void {
    this.owner.setTurnedOn(on);
  }

  /** Set which chat IDs can message the agent. Empty list clears the owner,
   *  which leaves the bot default-denied until someone claims it again. */
  setAllowedChatIds(ids: string[]): string[] {
    return this.owner.set(ids);
  }

  /** Whether a message from this chat is the owner's own. The bot is locked
   *  to the chats its owner claimed or allowed, and a private chat is one
   *  person. A group's id is negative: anyone in it can write there. */
  isOwner(chatId: string): boolean {
    return this.owner.has(chatId) && !chatId.startsWith("-");
  }

  /** Open the owner-claim window: the next chat to message the bot becomes
   *  its owner. Only meaningful while the bot is unowned — an owned bot
   *  must be cleared first, so a claim window can never silently transfer
   *  ownership away from the current owner. */
  openOwnerClaimWindow(): { ok: boolean; msRemaining: number; error?: string } {
    return this.owner.openClaim();
  }

  // ── Private ──

  private startPolling(token: string, botId: number): void {
    if (this.polling) return;
    this.polling = true;
    // A different bot is read from the beginning. The same bot keeps its
    // position and pending updates: Telegram learns that an update was handled
    // only from the next poll's offset, so a reconnect that lands before that
    // poll would otherwise be sent the update again and handle it twice.
    if (botId !== this.positionBotId) {
      this.positionBotId = botId;
      this.offset = 0;
      this.pendingUpdates = new Map();
      this.pendingUpdateOrder = [];
    }
    this.pollAbort = new AbortController();
    this.pollLoop(token);
  }

  private stopPolling(): void {
    this.polling = false;
    if (this.pollAbort) { this.pollAbort.abort(); this.pollAbort = null; }
  }

  private async pollLoop(token: string): Promise<void> {
    // This loop's own stop: `polling` is true again once a later connect starts.
    const signal = this.pollAbort?.signal;
    let consecutiveErrors = 0;

    while (this.polling && !signal?.aborted) {
      try {
        const result = await apiCall(token, "getUpdates", {
          offset: this.offset, timeout: 30, allowed_updates: ["message"],
        }, signal);
        if (signal?.aborted) return;

        if (!result.ok) {
          // 401 is the ONLY terminal poll error: the token is invalid or
          // revoked and retrying can never recover it. Every other failure
          // (router reboot, ISP blip, Telegram 5xx, DNS hiccup) is transient,
          // so we back off and keep polling at the 60s cap indefinitely rather
          // than permanently bricking the bridge after a few minutes of trouble.
          if (result.error_code === 401) {
            this.state = "error";
            this.lastError = "Bot token is invalid or revoked.";
            this.polling = false;
            return;
          }
          consecutiveErrors++;
          const delay = pollBackoffDelay(consecutiveErrors);
          telegramLogger.error(`[telegram] Poll error (attempt ${consecutiveErrors}, retry in ${Math.round(delay / 1000)}s): ${result.description}`);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }

        consecutiveErrors = 0;
        for (const update of result.result || []) {
          const id = Number(update.update_id);
          const prior = this.pendingUpdates.get(id);
          if (!prior) {
            const state = { done: false, delivered: false };
            this.pendingUpdates.set(id, state);
            this.pendingUpdateOrder.push(id);
            this.runPendingUpdate(update, token, state);
          } else if (prior.done && !prior.delivered) {
            prior.done = false;
            this.runPendingUpdate(update, token, prior);
          }
        }
        while (this.pendingUpdateOrder.length > 0) {
          const id = this.pendingUpdateOrder[0];
          const state = this.pendingUpdates.get(id);
          if (!state?.done || !state.delivered) break;
          this.pendingUpdateOrder.shift();
          this.pendingUpdates.delete(id);
          this.offset = id + 1;
        }
        if (this.pendingUpdateOrder.length > 0) await new Promise((resolve) => setTimeout(resolve, 250));
      } catch (e) {
        if (signal?.aborted || (e as Error).name === "AbortError") return;
        consecutiveErrors++;
        const delay = pollBackoffDelay(consecutiveErrors);
        telegramLogger.error(`[telegram] Poll error (attempt ${consecutiveErrors}, retry in ${Math.round(delay / 1000)}s): ${(e as Error).message}`);
        await new Promise(r => setTimeout(r, delay));
      }
    }
  }

  private runPendingUpdate(update: any, token: string, state: { done: boolean; delivered: boolean }): void {
    void this.handleUpdate(update, token)
      .then((delivered) => { state.delivered = delivered !== false; state.done = true; })
      .catch((error: Error) => { telegramLogger.error(`[telegram] Update ${update.update_id} failed: ${error.message}`); state.done = true; });
  }

  private async handleUpdate(update: any, token: string): Promise<boolean | void> {
    const msg = update.message;
    if (!msg) return;

    const chatId = String(msg.chat.id);
    const from = msg.from;
    const senderName = [from?.first_name, from?.last_name].filter(Boolean).join(" ") || chatId;

    // Unowned bot: claimable only inside an operator-opened window. Outside
    // it we default-deny, so a bot whose handle leaked can't be taken over by
    // whoever messages it first.
    const admission = this.owner.admit(chatId, senderName);
    if (!admission.admitted) {
      await this.sendMessage(chatId, admission.reply);
      return;
    }
    if (admission.claimed) await this.sendMessage(chatId, CLAIMED_REPLY);

    // Inbound voice: try to transcribe via the bridge-voice STT helper
    // BEFORE falling back to the legacy "saved file path" placeholder.
    // On any failure (no ffmpeg, no model, hallucination filter, etc.)
    // transcribeInboundVoice returns "" and we fall through to the old path.
    // When we DO get a transcript, the helper marks this turn as
    // voice-mirrored so the reply goes back as a voice note regardless of
    // the per-chat toggle.
    let text = typeof msg.text === "string" ? msg.text : "";
    let words: StatedWords = { typedParts: "all" };
    if (!text) {
      text = await transcribeInboundVoice(msg, token, chatId);
      if (text) words = { typedParts: "all", heard: true };
    }
    if (!text) {
      text = await describeNonTextMessage(msg, token) || "";
      words = captionWords(text, msg.caption);
    }
    if (!text) return;
    if (text.length > 10000) {
      await this.sendMessage(chatId, "Message too long (max 10,000 characters).");
      return;
    }
    const sessionId = buildMessagingSessionId("telegram", chatId);
    const preferVoiceReply = _voiceMirrorForChat.has(chatId);

    const safeName = (senderName || "unknown").replace(/[\x00-\x1f\x7f]/g, "");
    const safeText = text.slice(0, 80).replace(/[\x00-\x1f\x7f]/g, "");
    telegramLogger.info(`[telegram] ${safeName} (${chatId}): ${safeText}${text.length > 80 ? "..." : ""}`);

    return runDmTurn({
      channel: "telegram", key: chatId, onMessage: this.onMessage, running: this.running,
      message: {
        from: chatId, name: senderName, text, ...words, sessionId,
        deliveryId: `update:${String(update.update_id)}`,
        deliveryFingerprint: JSON.stringify(msg),
        deliveryTarget: chatId, preferVoiceReply,
      },
      send: (wire, speakable, progress) => dispatchReply(token, chatId, wire, speakable, progress),
      // Telegram's typing state expires in ~5s, so it is re-sent every 4s.
      typing: { send: () => apiCall(token, "sendChatAction", { chat_id: chatId, action: "typing" }), everyMs: 4000 },
      settled: () => { _voiceMirrorForChat.delete(chatId); },
    });
  }
}
