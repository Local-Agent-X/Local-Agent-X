import type { RouteHandler } from "../../../server-context.js";
import { jsonResponse } from "../../../server-utils.js";
import { handleCoreAuthRoutes } from "./core-openai.js";
import { handleAnthropicAuthRoutes } from "./anthropic.js";
import { handleXaiAuthRoutes } from "./xai.js";

const handlers: RouteHandler[] = [
  handleCoreAuthRoutes,
  handleAnthropicAuthRoutes,
  handleXaiAuthRoutes,
];

export const handleAuthRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  // Connecting and disconnecting an AI is the owner's here as it is from the
  // phone (routes/ai-connections.ts); the desktop page carries their sign-in.
  if (method !== "GET" && url.pathname.startsWith("/api/auth/") && role !== "operator") {
    jsonResponse(res, 403, { error: "Only the owner connects or disconnects AI providers, in Settings → AI & Models." }, req);
    return true;
  }
  for (const h of handlers) {
    if (await h(method, url, req, res, ctx, role)) return true;
  }
  return false;
};
