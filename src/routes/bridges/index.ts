import type { RouteHandler } from "../../server-context.js";
import { handleWhatsappRoutes } from "./whatsapp.js";
import { handleTelegramRoutes } from "./telegram.js";
import { handleBotChannelRoutes } from "./bot-channels.js";
import { handleSyncRoutes } from "./sync.js";
import { handleProtocolRoutes } from "./protocols.js";
import { handleCronRoutes } from "./cron.js";
import { handleVoiceCloneRoutes } from "./voice-clones.js";
import { handleCallSystemRoutes, handleSpeechModelRoutes, handleVoiceSetupRoutes } from "./voice-setup.js";
import { handleVoiceDictateRoutes } from "./voice-dictate.js";
import { handleSecretsRoutes } from "./secrets.js";
import { handleIntegrationsRoutes } from "./integrations.js";
import { handleAuthRoutes } from "./auth.js";

const handlers: RouteHandler[] = [
  handleWhatsappRoutes,
  handleTelegramRoutes,
  handleBotChannelRoutes,
  handleSyncRoutes,
  handleProtocolRoutes,
  handleCronRoutes,
  handleVoiceCloneRoutes,
  handleVoiceSetupRoutes,
  handleCallSystemRoutes,
  handleSpeechModelRoutes,
  handleVoiceDictateRoutes,
  handleSecretsRoutes,
  handleIntegrationsRoutes,
  handleAuthRoutes,
];

export const handleBridgeRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  for (const h of handlers) {
    if (await h(method, url, req, res, ctx, role)) return true;
  }
  return false;
};
