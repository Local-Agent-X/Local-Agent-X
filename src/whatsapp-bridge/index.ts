/**
 * WhatsApp Bridge via Baileys (WhatsApp Web protocol)
 *
 * Scan QR code → connected. No Meta Business API, no webhooks, no
 * public URL.
 *
 * Architecture:
 *   WhatsApp message → Baileys (WA Web) → this bridge → runAgent() →
 *   Baileys send → WhatsApp reply
 *
 * Setup:
 *   1. Hit POST /api/whatsapp/connect
 *   2. QR code appears in the response (and terminal)
 *   3. Scan it with WhatsApp on your phone (Linked Devices → Link a Device)
 *   4. Done — your agent is now on WhatsApp
 */

import { mkdirSync, existsSync, rmSync } from "node:fs";
// @ts-ignore — no types for qrcode
import QRCode from "qrcode";

import { createLogger } from "../logger.js";
import type { WhatsAppConnectionState, WhatsAppBridgeConfig, BridgeReply } from "./types.js";
import { splitMessage, toJid } from "./text-utils.js";
import { loadAllowedNumbers, saveAllowedNumbers, sanitizeNumbers } from "./allowed-numbers.js";
import { dispatchReplyToJid } from "./voice-reply.js";
import { createMessagesUpsertHandler } from "./message-handler.js";
import { createWhatsAppDurableDrainer } from "./durable-drain.js";
import { resolveWaVersion } from "./wa-version.js";
import { createRequire } from "node:module";
import { messagingChannelAuthPath, messagingChannelAuthReadyPath } from "../session/channel-registry.js";
const require = createRequire(import.meta.url);
const logger = createLogger("whatsapp-bridge");

// Reconnect backoff: base 5s, doubling, capped at 60s, retried FOREVER (broker pattern).
export const WA_RECONNECT_BASE_MS = 5000;
export const WA_RECONNECT_MAX_MS = 60_000;
export type { BridgeReply, WhatsAppBridgeConfig } from "./types.js";
export { getWhatsAppBridgeInstance, setWhatsAppBridgeInstance } from "./live-instance.js";

export class WhatsAppBridge {
  private dataDir: string;
  private authDir: string;
  onMessage: WhatsAppBridgeConfig["onMessage"];
  sock: any = null;
  state: WhatsAppConnectionState = "disconnected";
  private qrCode: string | null = null;
  private qrDataUrl: string | null = null;
  processingLock = new Set<string>();
  processedMessages = new Set<string>();
  phoneNumber: string | null = null;
  selfLid: string | null = null; // Owner's @lid JID for self-chat detection
  private lastError: string | null = null;
  allowedNumbers: Set<string> = new Set(); // Empty = owner-only (default-deny)
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private triggerDurableDrain: () => void;

  constructor(config: WhatsAppBridgeConfig) {
    this.dataDir = config.dataDir;
    this.authDir = messagingChannelAuthPath(config.dataDir, "whatsapp")!;
    this.onMessage = config.onMessage;
    this.triggerDurableDrain = createWhatsAppDurableDrainer({
      onMessage: this.onMessage,
      dispatch: (jid, phone, reply) => this.dispatchReplyToJid(jid, phone, reply),
      isConnected: () => this.state === "connected",
      onError: error => logger.error("[whatsapp] Durable inbound drain failed:", error.message),
    });
    this.allowedNumbers = loadAllowedNumbers(this.dataDir);

    // Prune dedup cache periodically — bounds growth on long-lived sessions;
    // the 500-entry floor still dedupes ~12-24h of activity for an active chat.
    setInterval(() => {
      if (this.processedMessages.size > 2000) {
        const entries = [...this.processedMessages];
        this.processedMessages = new Set(entries.slice(-500));
      }
    }, 30 * 60_000);
  }

  /** Start WhatsApp connection — generates QR code if not already paired */
  async connect(): Promise<{ state: WhatsAppConnectionState; qr?: string; qrDataUrl?: string; phone?: string }> {
    if (this.state === "connected") {
      return { state: "connected", phone: this.phoneNumber || undefined };
    }
    if (this.state === "connecting") {
      return { state: "connecting", qr: this.qrCode || undefined, qrDataUrl: this.qrDataUrl || undefined };
    }

    this.state = "connecting";
    this.lastError = null;

    try {
      await this.startSocket();
    } catch (e) {
      this.state = "disconnected";
      this.lastError = (e as Error).message;
      throw e;
    }

    // Wait up to 5s for QR or connection
    for (let i = 0; i < 50; i++) {
      if (this.qrCode || (this.state as WhatsAppConnectionState) === "connected") break;
      await new Promise(r => setTimeout(r, 100));
    }

    return {
      state: this.state,
      qr: this.qrCode || undefined,
      qrDataUrl: this.qrDataUrl || undefined,
      phone: this.phoneNumber || undefined,
    };
  }

  /** Disconnect cleanly */
  async disconnect(preservePairing = false): Promise<void> {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sock) {
      try {
        if (preservePairing) this.sock.end(); else await this.sock.logout();
      } catch {
        try { this.sock.end(); } catch {}
      }
      this.sock = null;
    }
    this.state = "disconnected";
    this.qrCode = null;
    this.qrDataUrl = null;
    this.phoneNumber = null;
    logger.info("[whatsapp] Disconnected");
  }

  /** Reset auth — removes saved session, forces new QR scan */
  async reset(): Promise<void> {
    await this.disconnect();
    if (existsSync(this.authDir)) {
      rmSync(this.authDir, { recursive: true, force: true });
      logger.info("[whatsapp] Auth state cleared — will need new QR scan");
    }
  }

  /** Send a message to a WhatsApp number */
  async sendMessage(to: string, text: string): Promise<boolean> {
    if (!this.sock || this.state !== "connected") {
      logger.error("[whatsapp] Cannot send — not connected");
      return false;
    }
    return this.sendToJid(toJid(to), text);
  }

  /** The JID for PROACTIVE messages to the owner's own (self) chat. On a LID account
   *  the self-chat is keyed by the @lid JID, not phone@s.whatsapp.net — sending to the
   *  phone JID lands in a different/undelivered thread (why proactive pings + self-sends
   *  weren't showing up). Inbound self-chat uses @lid, so we match it. */
  ownerSelfJid(): string | null {
    if (this.selfLid) return `${this.selfLid}@lid`;
    if (this.phoneNumber) return `${this.phoneNumber}@s.whatsapp.net`;
    return null;
  }

  /** Send a proactive message to the owner's self-chat (correct @lid JID). */
  async sendToOwner(text: string): Promise<boolean> {
    const jid = this.ownerSelfJid();
    if (!jid || !this.sock || this.state !== "connected") return false;
    return this.sendToJid(jid, text);
  }

  /** Send an OGG/Opus buffer as a WhatsApp voice note (ptt=true → voice bubble). */
  async sendVoiceToJid(jid: string, ogg: Buffer): Promise<boolean> {
    if (!this.sock || this.state !== "connected") return false;
    try {
      await this.sock.sendMessage(jid, {
        audio: ogg,
        mimetype: "audio/ogg; codecs=opus",
        ptt: true,
      });
      return true;
    } catch (e) {
      logger.error("[whatsapp] sendVoice error:", (e as Error).message);
      return false;
    }
  }

  /** Send an image to the owner's self-chat (the @lid JID, as sendToOwner). */
  async sendImageToOwner(image: Buffer, caption?: string): Promise<boolean> {
    const jid = this.ownerSelfJid();
    return jid ? this.sendImage(jid, image, caption) : false;
  }

  /** Send an image (buffer) with optional caption. `to` is a number or a JID. */
  async sendImage(to: string, image: Buffer, caption?: string): Promise<boolean> {
    if (!this.sock || this.state !== "connected") {
      logger.error("[whatsapp] Cannot send image — not connected");
      return false;
    }
    try {
      await this.sock.sendMessage(toJid(to), { image, caption: caption || "" });
      return true;
    } catch (e) {
      logger.error("[whatsapp] sendImage error:", (e as Error).message);
      return false;
    }
  }

  /** Send a video to the owner's self-chat (the @lid JID, as sendToOwner). */
  async sendVideoToOwner(video: Buffer, caption?: string): Promise<boolean> {
    const jid = this.ownerSelfJid();
    return jid ? this.sendVideo(jid, video, caption) : false;
  }

  /** Send a video (buffer) with optional caption. */
  async sendVideo(to: string, video: Buffer, caption?: string): Promise<boolean> {
    if (!this.sock || this.state !== "connected") {
      logger.error("[whatsapp] Cannot send video — not connected");
      return false;
    }
    try {
      await this.sock.sendMessage(toJid(to), { video, caption: caption || "" });
      return true;
    } catch (e) {
      logger.error("[whatsapp] sendVideo error:", (e as Error).message);
      return false;
    }
  }

  /** Get current status (with rendered QR image as data URL) */
  async getStatus(): Promise<{
    state: WhatsAppConnectionState;
    phone: string | null;
    qr: string | null;
    qrDataUrl: string | null;
    qrImageUrl: string | null;
    error: string | null;
    allowedNumbers: string[];
    hasSavedSession: boolean;
  }> {
    let qrImageUrl: string | null = null;
    if (this.qrCode) {
      try {
        qrImageUrl = await QRCode.toDataURL(this.qrCode, { width: 280, margin: 2 });
      } catch {}
    }
    return {
      state: this.state,
      phone: this.phoneNumber,
      qr: this.qrCode,
      qrDataUrl: this.qrDataUrl,
      qrImageUrl,
      error: this.lastError,
      allowedNumbers: [...this.allowedNumbers],
      hasSavedSession: existsSync(messagingChannelAuthReadyPath(this.dataDir, "whatsapp")!),
    };
  }

  /** Whether a message from this number is the owner's own: the linked
   *  account writing to itself. An allowed number is someone else. */
  isOwner(phone: string): boolean {
    return !!this.phoneNumber && phone === this.phoneNumber;
  }

  /** Set which phone numbers can message the agent (in addition to owner) */
  setAllowedNumbers(numbers: string[]): void {
    this.allowedNumbers = sanitizeNumbers(numbers);
    saveAllowedNumbers(this.dataDir, this.allowedNumbers);
  }

  /** Send directly to a JID. Public so the message-handler module can invoke it. */
  async sendToJid(jid: string, text: string): Promise<boolean> {
    if (!this.sock || this.state !== "connected") return false;
    const chunks = splitMessage(text, 4000);
    for (const chunk of chunks) {
      try {
        await this.sock.sendMessage(jid, { text: chunk });
      } catch (e) {
        logger.error("[whatsapp] Send error:", (e as Error).message);
        return false;
      }
      if (chunks.length > 1) await new Promise(r => setTimeout(r, 300));
    }
    return true;
  }

  /** Voice/text reply dispatcher. Public for the message-handler module; delegates to
   *  the standalone voice-reply helper, supplying the bridge's send callbacks. */
  async dispatchReplyToJid(jid: string, phone: string, reply: BridgeReply): Promise<boolean> {
    return dispatchReplyToJid(
      { sendToJid: (j, t) => this.sendToJid(j, t), sendVoiceToJid: (j, o) => this.sendVoiceToJid(j, o) },
      jid,
      phone,
      reply,
    );
  }

  /** Delay for the next reconnect: capped exponential backoff with ±25% jitter. */
  private reconnectDelayMs(attempt: number): number {
    const capped = Math.min(WA_RECONNECT_MAX_MS, WA_RECONNECT_BASE_MS * 2 ** (attempt - 1));
    return Math.round(capped * (0.75 + 0.5 * Math.random()));
  }

  /** Schedule a reconnect, retrying FOREVER until connected or stopped. A startSocket
   *  throw (wake-from-sleep DNS error) reschedules instead of leaving a terminal state;
   *  disconnect()/logout set "disconnected", which the gate below honours (no resurrect). */
  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.state === "disconnected") return;
    this.reconnectAttempt += 1;
    const delay = this.reconnectDelayMs(this.reconnectAttempt);
    this.state = "connecting";
    logger.info(`[whatsapp] Reconnect attempt ${this.reconnectAttempt} in ${delay}ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.startSocket().catch(e => {
        this.lastError = (e as Error).message;
        logger.error("[whatsapp] Reconnect failed:", this.lastError);
        this.scheduleReconnect();
      });
    }, delay);
  }

  private async startSocket(): Promise<void> {
    const baileys = await import("@whiskeysockets/baileys");
    const makeWASocket = (baileys as any).default ?? baileys.makeWASocket;
    const { useMultiFileAuthState, DisconnectReason, makeCacheableSignalKeyStore } = baileys;

    mkdirSync(this.authDir, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    // Read on every (re)connect, so a bridge left retrying picks up the
    // version WhatsApp starts requiring without a restart.
    const version = (await resolveWaVersion(baileys)) ?? undefined;
    logger.info(`[whatsapp] Connecting as WhatsApp Web ${version ? version.join(".") : "(Baileys' built-in version)"}`);

    const silentLogger = {
      level: "silent",
      child: () => silentLogger,
      trace: () => {}, debug: () => {}, info: () => {}, warn: () => {},
      error: console.error, fatal: console.error,
    } as any;

    this.sock = makeWASocket({
      version,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, silentLogger),
      },
      browser: ["Local Agent X", "cli", "1.0"],
      logger: silentLogger,
      printQRInTerminal: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
    });

    const lidLookup = this.sock.signalRepository?.lidMapping;

    this.sock.ev.on("creds.update", saveCreds);

    // Connection state changes — QR, disconnect classification, reconnect, connect.
    this.sock.ev.on("connection.update", (update: any) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this.qrCode = qr;
        this.state = "qr";
        this.qrDataUrl = qr;
        try {
          const qrt = require("qrcode-terminal");
          qrt.generate(qr, { small: true });
        } catch {}
        logger.info("[whatsapp] QR code ready — scan with WhatsApp → Linked Devices → Link a Device");
      }

      if (connection === "close") {
        this.qrCode = null;
        this.qrDataUrl = null;
        const statusCode = (lastDisconnect?.error as any)?.output?.statusCode;
        const reason = statusCode || "unknown";

        if (statusCode === DisconnectReason.loggedOut) {
          logger.info("[whatsapp] Logged out — clearing session");
          this.state = "disconnected";
          this.sock = null;
          if (existsSync(this.authDir)) {
            rmSync(this.authDir, { recursive: true, force: true });
          }
        } else if (statusCode === DisconnectReason.connectionReplaced) {
          logger.info("[whatsapp] Connection replaced by another session — stopped.");
          this.state = "disconnected";
          this.lastError = "Connection replaced by another WhatsApp Web session. Close other sessions first, then reconnect.";
          this.sock = null;
        } else {
          logger.info(`[whatsapp] Disconnected (reason: ${reason}) — scheduling reconnect...`);
          this.scheduleReconnect();
        }
      }

      if (connection === "open") {
        this.state = "connected";
        this.reconnectAttempt = 0; // stable session → next drop reconnects fast
        this.qrCode = null;
        this.qrDataUrl = null;
        const me = this.sock?.user;
        this.phoneNumber = me?.id?.split(":")[0] || me?.id || null;
        // Strip both @lid suffix AND :device suffix from lid
        // (e.g. "ABC123:5@lid" → "ABC123")
        this.selfLid = me?.lid?.replace(/@.*$/, "").split(":")[0] || null;
        logger.info(`[whatsapp] Connected as ${this.phoneNumber} (lid=${this.selfLid})`);
        try { this.sock.sendPresenceUpdate("available"); } catch {}
        this.triggerDurableDrain();
      }
    });

    // Incoming message processing — see message-handler.ts (structural-types `this`).
    const handleMessagesUpsert = createMessagesUpsertHandler(this, lidLookup);

    // Register ONCE — in Baileys v7 both `ev.on('messages.upsert')` and `ev.process` fire,
    // so registering both ran downloadMediaMessage + Whisper STT twice per voice note.
    this.sock.ev.on("messages.upsert", handleMessagesUpsert);
  }
}
