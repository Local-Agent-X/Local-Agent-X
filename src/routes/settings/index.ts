import type { RouteHandler } from "../../server-context.js";
import { handleSystemRoutes } from "./system.js";
import { handleUpdateRoutes } from "./updates.js";
import { handleRollbackRoutes } from "./rollback.js";
import { handleDecommissionRoutes } from "./decommission.js";
import { handleDiagnosticsRoutes } from "./diagnostics.js";
import { handlePluginsRoutes } from "./plugins.js";
import { handlePreferencesRoutes } from "./preferences.js";
import { handleProvidersRoutes } from "./providers.js";
import { handleExportRoutes } from "./security.js";
import { handleMoodRoutes } from "./mood.js";
import { handleAndroidRoutes } from "./android.js";
import { handleChatProfileRoute } from "./chat-profile.js";

const handlers: RouteHandler[] = [
  handleSystemRoutes,
  handleUpdateRoutes,
  handleRollbackRoutes,
  handleDecommissionRoutes,
  handleDiagnosticsRoutes,
  handlePluginsRoutes,
  handlePreferencesRoutes,
  handleProvidersRoutes,
  handleExportRoutes,
  handleMoodRoutes,
  handleAndroidRoutes,
  handleChatProfileRoute,
];

export const handleSettingsRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  for (const h of handlers) {
    if (await h(method, url, req, res, ctx, role)) return true;
  }
  return false;
};
