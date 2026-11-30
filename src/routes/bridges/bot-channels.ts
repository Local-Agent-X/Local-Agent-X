// Settings routes for the bot channels that came after Telegram (Discord,
// Slack): status, connect, disconnect, and who owns the bot. One route set
// for both, keyed by the channel id; the bridges share their shape
// (messaging-bridge/connection.ts BotStatus).
//
// Connecting a bot and choosing its owner decide who can drive the agent, so
// they are the signed-in user's: a request in an agent's role is refused.

import type { RouteHandler, ServerContext } from "../../server-context.js";
import { jsonResponse, safeErrorMessage, safeParseBody } from "../../server-utils.js";
import { getMessagingBridge, getMessagingChannelDefinition } from "../../session/channel-registry.js";
import { sanitizeDiscordIds } from "../../discord-bridge/index.js";
import { sanitizeSlackIds } from "../../slack-bridge/index.js";

const BOT_CHANNELS = { discord: sanitizeDiscordIds, slack: sanitizeSlackIds } as const;
type BotChannel = keyof typeof BOT_CHANNELS;

const ROUTE = /^\/api\/bot-channels\/(discord|slack)\/(status|connect|disconnect|claim|owner)$/;

/** The vault secrets the channel needs, and which are saved. */
function secretsOf(ctx: ServerContext, id: BotChannel): { name: string; saved: boolean }[] {
  const definition = getMessagingChannelDefinition(id);
  return [definition.tokenSecret, definition.appTokenSecret]
    .filter((name): name is NonNullable<typeof name> => name !== null)
    .map((name) => ({ name, saved: ctx.secretsStore.has(name) }));
}

export const handleBotChannelRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  const match = ROUTE.exec(url.pathname);
  if (!match) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  const id = match[1] as BotChannel;
  const action = match[2];
  const bridge = getMessagingBridge(id);
  if (!bridge) { json(503, { error: `${getMessagingChannelDefinition(id).displayName} is not running in this server.` }); return true; }

  if (method === "GET" && action === "status") {
    const secrets = secretsOf(ctx, id);
    json(200, { ...bridge.getStatus(), secrets, hasToken: secrets.every((s) => s.saved) });
    return true;
  }
  if (method !== "POST" || action === "status") return false;
  if (role === "agent") { json(403, { error: "Only the signed-in user can connect a bot or choose its owner." }); return true; }
  const changed = () => ctx.broadcastAll({ type: "settings_changed", settings: { botChannels: id } });

  try {
    if (action === "connect") { json(200, await bridge.connect()); changed(); return true; }
    if (action === "disconnect") { bridge.disconnect(); json(200, { ok: true }); changed(); return true; }
    if (action === "claim") { json(200, bridge.openOwnerClaimWindow()); changed(); return true; }
    // owner
    const body = await safeParseBody(req);
    const requested = (body as { chatIds?: unknown } | null)?.chatIds;
    if (!Array.isArray(requested)) { json(400, { error: "chatIds must be an array" }); return true; }
    // Validate before saving: a typo must not clear a working owner.
    if (requested.length > 0 && BOT_CHANNELS[id](requested.map(String)).size === 0) {
      json(400, { error: id === "discord"
        ? "No valid user IDs. A Discord user ID is a long number: turn on Developer Mode, then right-click your name → Copy User ID."
        : "No valid member IDs. A Slack member ID starts with U: open your profile → ⋮ → Copy member ID." });
      return true;
    }
    json(200, { ok: true, chatIds: bridge.setAllowedChatIds(requested.map(String)) });
    changed();
  } catch (e) {
    json(500, { error: safeErrorMessage(e) });
  }
  return true;
};
