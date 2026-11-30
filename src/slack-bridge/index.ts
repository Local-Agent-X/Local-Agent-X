/**
 * Slack app bridge: chat with the agent by direct-messaging your Slack app.
 * The app runs in Socket Mode, so no public Request URL is needed. It needs a
 * bot token (xoxb-) and an app-level token (xapp-, connections:write).
 */

import type { SlackBridge as SlackBridgeClass } from "./bridge.js";
import { getMessagingBridge, setMessagingBridge } from "../session/channel-registry.js";

export { SlackBridge, sanitizeSlackIds } from "./bridge.js";
export type { SlackBridgeConfig } from "./bridge.js";

export function setSlackBridgeInstance(b: SlackBridgeClass | null): void {
  setMessagingBridge("slack", b);
}
export function getSlackBridgeInstance(): SlackBridgeClass | null {
  return getMessagingBridge("slack");
}
