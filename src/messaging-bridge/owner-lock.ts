// Who a bot-token channel answers. A bot token carries no identity: anyone who
// finds the bot (a Telegram handle, a Discord bot in a shared server, a Slack
// app in the workspace) can message it. So each such channel default-denies:
// only the ids in its allowlist reach the agent, and the list starts empty.
//
// Ownership is claimed explicitly. The user opens a short window from
// Settings, and the next direct message during that window locks the bot to
// its sender. The window lives in memory only and is deliberately never
// persisted: a window that survived a restart would re-open the unattended
// claim race it exists to close.
//
// The list lives in the channel's config file (session/channel-registry.ts),
// as `{ "allowedChatIds": [...], "turnedOn": true }`. `turnedOn` records that
// the user connected the chat channel and has not disconnected it, so a bot
// still waiting for its owner comes back after a restart; a token saved only
// for the integration of the same name never sets it.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createLogger } from "../logger.js";
import {
  getMessagingChannelDefinition,
  messagingChannelConfigPath,
  type MessagingChannelId,
} from "../session/channel-registry.js";

const logger = createLogger("messaging-bridge");

export const CLAIM_WINDOW_MS = 120_000;

/** Milliseconds left on a claim window, 0 when closed or expired. */
export function claimWindowRemainingMs(expiresAt: number, now: number): number {
  return Math.max(0, expiresAt - now);
}

/** Turns raw ids into the channel's valid ids, dropping anything implausible. */
export type IdSanitizer = (ids: string[]) => Set<string>;

/** What an inbound message from `id` may do. `reply` is what to tell a sender who is refused. */
export type Admission = { admitted: true; claimed: boolean } | { admitted: false; reply: string };

/** The channel's config file as stored, `{}` when there is none. */
function readChannelConfig(dataDir: string, channel: MessagingChannelId): { allowedChatIds?: unknown; turnedOn?: unknown } {
  try {
    const path = messagingChannelConfigPath(dataDir, channel);
    if (existsSync(path)) return JSON.parse(readFileSync(path, "utf-8")) ?? {};
  } catch (e) {
    logger.error(`[${channel}] Failed to load its config:`, (e as Error).message);
  }
  return {};
}

export function readAllowedIds(dataDir: string, channel: MessagingChannelId, sanitize: IdSanitizer): Set<string> {
  const cfg = readChannelConfig(dataDir, channel);
  return Array.isArray(cfg.allowedChatIds) ? sanitize(cfg.allowedChatIds.map(String)) : new Set();
}

export class OwnerLock {
  private allowed: Set<string>;
  private on: boolean;
  private claimExpiresAt = 0;

  constructor(
    private readonly dataDir: string,
    private readonly channel: MessagingChannelId,
    private readonly sanitize: IdSanitizer,
  ) {
    this.allowed = readAllowedIds(dataDir, channel, sanitize);
    this.on = readChannelConfig(dataDir, channel).turnedOn === true;
  }

  /** Re-read the list, in case it was edited while the bridge was down. */
  reload(): void {
    this.allowed = readAllowedIds(this.dataDir, this.channel, this.sanitize);
    this.on = readChannelConfig(this.dataDir, this.channel).turnedOn === true;
  }

  /** Whether the user connected the chat channel and has not disconnected it. */
  turnedOn(): boolean {
    return this.on;
  }

  setTurnedOn(on: boolean): void {
    this.on = on;
    this.save();
  }

  private save(): void {
    try {
      const cfg = { allowedChatIds: [...this.allowed], ...(this.on ? { turnedOn: true } : {}) };
      writeFileSync(messagingChannelConfigPath(this.dataDir, this.channel), JSON.stringify(cfg, null, 2));
    } catch (e) {
      logger.error(`[${this.channel}] Failed to save its config:`, (e as Error).message);
    }
  }

  ids(): string[] {
    return [...this.allowed];
  }

  has(id: string): boolean {
    return this.allowed.has(id);
  }

  /** Replace the list. An empty list clears the owner, which leaves the bot
   *  default-denied until someone claims it again. */
  set(ids: string[]): string[] {
    this.allowed = this.sanitize(ids.map(String));
    this.save();
    if (this.allowed.size > 0) this.claimExpiresAt = 0;
    return [...this.allowed];
  }

  claimMsRemaining(now = Date.now()): number {
    return claimWindowRemainingMs(this.claimExpiresAt, now);
  }

  /** Open the claim window. Only while the bot is unowned: an owned bot must be
   *  cleared first, so a claim window can never silently move ownership. */
  openClaim(): { ok: boolean; msRemaining: number; error?: string } {
    if (this.allowed.size > 0) {
      return { ok: false, msRemaining: 0, error: "Bot already has an owner. Clear the owner first to re-claim." };
    }
    this.claimExpiresAt = Date.now() + CLAIM_WINDOW_MS;
    logger.info(`[${this.channel}] Owner-claim window open for ${CLAIM_WINDOW_MS / 1000}s`);
    return { ok: true, msRemaining: CLAIM_WINDOW_MS };
  }

  /** Decide an inbound message from `id`. An unowned bot is claimed by the
   *  first sender inside an open window, and refuses everyone outside one. */
  admit(id: string, senderName: string): Admission {
    const name = getMessagingChannelDefinition(this.channel).displayName;
    if (this.allowed.size === 0) {
      if (this.claimMsRemaining() === 0) {
        logger.warn(`[${this.channel}] Rejected message from ${id} (${senderName}): bot is unowned and no claim window is open`);
        return { admitted: false, reply: `This bot has no owner yet. Open Settings → Communication → ${name}, click "Claim ownership", then message the bot again within 2 minutes.` };
      }
      this.set([id]);
      logger.info(`[${this.channel}] Owner claimed by ${id} (${senderName})`);
      return { admitted: true, claimed: true };
    }
    if (!this.allowed.has(id)) {
      logger.info(`[${this.channel}] Blocked message from unauthorized ${id} (${senderName})`);
      return { admitted: false, reply: "Access denied. This bot is locked to its owner." };
    }
    return { admitted: true, claimed: false };
  }
}

/** What a newly claimed bot tells its owner. */
export const CLAIMED_REPLY = "Locked to your account. Only you can use this bot now.";
