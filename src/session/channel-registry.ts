import { join } from "node:path";
import type { TelegramBridge } from "../telegram-bridge/index.js";
import type { WhatsAppBridge } from "../whatsapp-bridge/index.js";
import type { DiscordBridge } from "../discord-bridge/index.js";
import type { SlackBridge } from "../slack-bridge/index.js";

export type MessagingChannelId = "telegram" | "whatsapp" | "discord" | "slack";

export interface MessagingChannelDefinition {
  readonly id: MessagingChannelId;
  readonly displayName: "Telegram" | "WhatsApp" | "Discord" | "Slack";
  readonly sessionPrefix: "tg-" | "wa-" | "dc-" | "sl-";
  readonly configFile: "telegram-config.json" | "whatsapp-config.json" | "discord-config.json" | "slack-config.json";
  /** The vault secret the bot signs in with. Shared with the channel's
   *  integration of the same name, so one saved key serves both. */
  readonly tokenSecret: "TELEGRAM_BOT_TOKEN" | "DISCORD_BOT_TOKEN" | "SLACK_BOT_TOKEN" | null;
  /** A second secret the live connection needs (Slack's Socket Mode app token). */
  readonly appTokenSecret: "SLACK_APP_TOKEN" | null;
  readonly authDirectory: "whatsapp-auth" | null;
  readonly authReadyFile: "creds.json" | null;
  readonly supportsQrPairing: boolean;
}

const definitions: Record<MessagingChannelId, MessagingChannelDefinition> = {
  telegram: Object.freeze({
    id: "telegram",
    displayName: "Telegram",
    sessionPrefix: "tg-",
    configFile: "telegram-config.json",
    tokenSecret: "TELEGRAM_BOT_TOKEN",
    appTokenSecret: null,
    authDirectory: null,
    authReadyFile: null,
    supportsQrPairing: false,
  }),
  whatsapp: Object.freeze({
    id: "whatsapp",
    displayName: "WhatsApp",
    sessionPrefix: "wa-",
    configFile: "whatsapp-config.json",
    tokenSecret: null,
    appTokenSecret: null,
    authDirectory: "whatsapp-auth",
    authReadyFile: "creds.json",
    supportsQrPairing: true,
  }),
  discord: Object.freeze({
    id: "discord",
    displayName: "Discord",
    sessionPrefix: "dc-",
    configFile: "discord-config.json",
    tokenSecret: "DISCORD_BOT_TOKEN",
    appTokenSecret: null,
    authDirectory: null,
    authReadyFile: null,
    supportsQrPairing: false,
  }),
  slack: Object.freeze({
    id: "slack",
    displayName: "Slack",
    sessionPrefix: "sl-",
    configFile: "slack-config.json",
    tokenSecret: "SLACK_BOT_TOKEN",
    appTokenSecret: "SLACK_APP_TOKEN",
    authDirectory: null,
    authReadyFile: null,
    supportsQrPairing: false,
  }),
};

/** Every messaging channel, a new one included the moment it is defined here. */
export function messagingChannelIds(): MessagingChannelId[] {
  return Object.keys(definitions) as MessagingChannelId[];
}

export function isMessagingChannelId(value: unknown): value is MessagingChannelId {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(definitions, value);
}

export function getMessagingChannelDefinition(id: MessagingChannelId): MessagingChannelDefinition {
  return definitions[id];
}

export function messagingChannelConfigPath(dataDir: string, id: MessagingChannelId): string {
  return join(dataDir, definitions[id].configFile);
}

export function messagingChannelAuthPath(dataDir: string, id: MessagingChannelId): string | null {
  const directory = definitions[id].authDirectory;
  return directory ? join(dataDir, directory) : null;
}

export function messagingChannelAuthReadyPath(dataDir: string, id: MessagingChannelId): string | null {
  const definition = definitions[id];
  return definition.authDirectory && definition.authReadyFile
    ? join(dataDir, definition.authDirectory, definition.authReadyFile)
    : null;
}

export function parseMessagingSessionTarget(
  sessionId: string,
): { channel: MessagingChannelId; target: string } | null {
  for (const id of Object.keys(definitions) as MessagingChannelId[]) {
    const prefix = definitions[id].sessionPrefix;
    if (sessionId.startsWith(prefix)) return { channel: id, target: sessionId.slice(prefix.length) };
  }
  return null;
}

/** The chat of a person who linked their accounts on several channels
 *  (router.ts), which the id itself does not say the channels of. */
const LINKED_SESSION_PREFIX = "linked:";
export const linkedSessionId = (canonicalId: string): string => `${LINKED_SESSION_PREFIX}${canonicalId}`;

/** Is this a chat held over a messaging channel, by its id: a channel's own
 *  session, one keyed by channel and sender (router.ts), or a linked one? */
export function isMessagingSession(sessionId: string): boolean {
  return parseMessagingSessionTarget(sessionId) !== null || sessionId.startsWith(LINKED_SESSION_PREFIX)
    || messagingChannelIds().some((id) => sessionId.startsWith(`${id}:`));
}

export function buildMessagingSessionId(id: MessagingChannelId, target: string): string {
  return `${definitions[id].sessionPrefix}${target}`;
}

interface MessagingBridgeMap {
  telegram: TelegramBridge;
  whatsapp: WhatsAppBridge;
  discord: DiscordBridge;
  slack: SlackBridge;
}

const liveBridges: Partial<MessagingBridgeMap> = {};

export function setMessagingBridge<T extends MessagingChannelId>(
  id: T,
  bridge: MessagingBridgeMap[T] | null,
): void {
  if (bridge === null) delete liveBridges[id];
  else liveBridges[id] = bridge;
}

export function getMessagingBridge<T extends MessagingChannelId>(id: T): MessagingBridgeMap[T] | null {
  return (liveBridges[id] as MessagingBridgeMap[T] | undefined) ?? null;
}
