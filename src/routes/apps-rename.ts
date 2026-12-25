/**
 * POST /api/apps/<id>/rename: move a workspace app's folder to the new name's
 * slug and repoint the sidebar pins at it. Called from handleAppRoutes (apps.ts).
 */
import { existsSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { resolve } from "node:path";
import type { ServerContext } from "../server-context.js";
import { safeParseBody } from "../server-utils.js";
import { reloadSettings, saveSettings } from "../settings.js";

import { createLogger } from "../logger.js";
const logger = createLogger("routes.apps");

export async function handleAppRenameRoute(
  method: string,
  appPath: string,
  req: IncomingMessage,
  json: (status: number, data: unknown) => void,
  ctx: ServerContext,
): Promise<boolean> {
  const appReg = ctx.appRegistry;

  // Rename a workspace-only app (and update any sidebar pins pointing at it).
  // Registry-based apps (with a definition.json in ~/.lax/apps/) aren't supported
  // yet — renaming their id requires rewriting the def file + audit refs
  // and AppRegistry.update() intentionally blocks id changes.
  if (method === "POST" && appPath.match(/^\/api\/apps\/[a-zA-Z0-9_-]+\/rename$/)) {
    const oldId = appPath.split("/")[3];
    const body = await safeParseBody(req);
    if (!body || typeof body.name !== "string" || !body.name.trim()) {
      json(400, { error: "name required" }); return true;
    }
    if (appReg.get(oldId)) {
      json(400, { error: "Rename isn't supported for registered apps yet. Edit the display name in the IDE or delete + re-create." });
      return true;
    }
    const displayName = body.name.trim().slice(0, 80);
    const newId = displayName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
    if (!newId) { json(400, { error: "name produces empty slug — use letters/numbers" }); return true; }
    if (newId === oldId) { json(200, { ok: true, id: oldId, name: displayName, renamed: false }); return true; }

    const wsApps = resolve(ctx.config.workspace, "apps");
    const oldDir = resolve(wsApps, oldId);
    const newDir = resolve(wsApps, newId);
    if (!newDir.startsWith(wsApps)) { json(400, { error: "invalid new id" }); return true; }
    if (!existsSync(oldDir)) { json(404, { error: `No folder at workspace/apps/${oldId}` }); return true; }
    if (existsSync(newDir)) { json(409, { error: `An app named "${newId}" already exists` }); return true; }
    if (appReg.get(newId)) { json(409, { error: `Registry already has "${newId}"` }); return true; }

    try {
      const { renameSync } = await import("node:fs");
      renameSync(oldDir, newDir);
    } catch (e) { json(500, { error: `folder rename failed: ${(e as Error).message}` }); return true; }

    // Update any sidebar pin that pointed at /apps/<oldId>/. reloadSettings()
    // gives a fresh whole-object disk read; saveSettings() atomically rewrites
    // the WHOLE object (mode 0600) AND updates the loadSettings() cache that
    // /api/apps reads — coherent without a trailing reloadSettings().
    try {
      const s = reloadSettings();
      const pins = (s.sidebarPins || []) as Array<{ name: string; icon: string; url: string }>;
      let changed = false;
      for (const p of pins) {
        if (p.url === `/apps/${oldId}/` || p.url === `/apps/${oldId}`) {
          p.url = `/apps/${newId}/`;
          changed = true;
        }
      }
      if (changed) {
        s.sidebarPins = pins;
        saveSettings(s);
        try { const { broadcastAll } = await import("../chat-ws/index.js"); broadcastAll({ type: "sidebar_pins_changed", pins }); } catch {}
      }
    } catch (e) { logger.warn(`[apps] pin update after rename failed: ${(e as Error).message}`); }

    json(200, { ok: true, id: newId, name: displayName, renamed: true }); return true;
  }

  return false;
}
