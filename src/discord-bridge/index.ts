/**
 * Discord bot bridge: chat with the agent by direct-messaging your Discord
 * bot. Create an application in the Discord Developer Portal, add a bot,
 * paste its token, connect, then claim ownership. The bot holds one live
 * gateway socket, so no webhook or public URL is needed.
 */

import type { DiscordBridge as DiscordBridgeClass } from "./bridge.js";
import { getMessagingBridge, setMessagingBridge } from "../session/channel-registry.js";

export { DiscordBridge, sanitizeDiscordIds } from "./bridge.js";
export type { DiscordBridgeConfig } from "./bridge.js";

export function setDiscordBridgeInstance(b: DiscordBridgeClass | null): void {
  setMessagingBridge("discord", b);
}
export function getDiscordBridgeInstance(): DiscordBridgeClass | null {
  return getMessagingBridge("discord");
}
