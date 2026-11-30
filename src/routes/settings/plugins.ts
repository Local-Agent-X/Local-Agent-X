import type { RouteHandler } from "../../server-context.js";
import { jsonResponse, safeParseBody, safeErrorMessage } from "../../server-utils.js";
import { generateFullSpec } from "../../api-docs.js";
import { pluginManager } from "../../plugin-system.js";
import { PLUGIN_GRANT_HASH_RE, setPluginGrant } from "../../plugin-system/plugin-grants.js";

export const handlePluginsRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  // API docs
  if (method === "GET" && url.pathname === "/api/docs") {
    json(200, generateFullSpec()); return true;
  }

  // Plugins
  if (method === "GET" && url.pathname === "/api/plugins") {
    json(200, pluginManager.listPlugins()); return true;
  }
  if (method === "POST" && url.pathname === "/api/plugins/load") {
    if (role !== "operator") { json(403, { error: "Operator access required" }); return true; }
    const body = await safeParseBody(req); if (body === null) { json(400, { error: "Invalid JSON" }); return true; }
    try {
      const manifest = await pluginManager.loadPlugin(String(body.path));
      const plugin = pluginManager.getPluginStatus(manifest.id);
      ctx.broadcastAll({ type: "settings_changed", settings: { plugins: true } });
      json(200, { ok: true, plugin });
    } catch { json(400, { error: "Plugin load could not be completed" }); }
    return true;
  }
  if (method === "POST" && url.pathname === "/api/plugins/unload") {
    if (role !== "operator") { json(403, { error: "Operator access required" }); return true; }
    const body = await safeParseBody(req); if (body === null) { json(400, { error: "Invalid JSON" }); return true; }
    try {
      const id = String(body.id);
      if (!pluginManager.disablePlugin(id)) throw new Error(`Plugin "${id}" is not registered`);
      ctx.broadcastAll({ type: "settings_changed", settings: { plugins: true } });
      json(200, { ok: true });
    } catch (e) { json(400, { error: safeErrorMessage(e) }); }
    return true;
  }
  if (method === "POST" && url.pathname === "/api/plugins/enable") {
    if (role !== "operator") { json(403, { error: "Operator access required" }); return true; }
    const body = await safeParseBody(req); if (body === null) { json(400, { error: "Invalid JSON" }); return true; }
    try {
      const manifest = await pluginManager.enablePlugin(String(body.id));
      const plugin = pluginManager.getPluginStatus(manifest.id);
      ctx.broadcastAll({ type: "settings_changed", settings: { plugins: true } });
      json(200, { ok: true, plugin });
    } catch { json(400, { error: "Plugin enable could not be completed" }); }
    return true;
  }
  if (method === "POST" && url.pathname === "/api/plugins/retry") {
    if (role !== "operator") { json(403, { error: "Operator access required" }); return true; }
    const body = await safeParseBody(req); if (body === null) { json(400, { error: "Invalid JSON" }); return true; }
    try {
      const manifest = await pluginManager.retryPlugin(String(body.id));
      const plugin = pluginManager.getPluginStatus(manifest.id);
      ctx.broadcastAll({ type: "settings_changed", settings: { plugins: true } });
      json(200, { ok: true, plugin });
    } catch { json(400, { error: "Plugin retry could not be completed" }); }
    return true;
  }

  // The operator's one-time approval of an unsigned plugin, bound to the exact
  // hash its "needs your approval" status shows. Withdrawing it also turns off
  // an unsigned plugin that is running on it.
  if (method === "POST" && url.pathname === "/api/plugins/grant") {
    if (role !== "operator") { json(403, { error: "Operator access required" }); return true; }
    const body = await safeParseBody(req); if (body === null) { json(400, { error: "Invalid JSON" }); return true; }
    const id = typeof body.id === "string" ? body.id : "";
    const hash = typeof body.hash === "string" ? body.hash : "";
    if (!id || typeof body.approved !== "boolean" || (body.approved && !PLUGIN_GRANT_HASH_RE.test(hash))) {
      json(400, { error: "id, approved and (to approve) a sha256 hash are required" }); return true;
    }
    const outcome = applyPluginGrant(id, body.approved ? hash : null);
    if (outcome.changed) ctx.broadcastAll({ type: "settings_changed", settings: { plugins: true } });
    if (outcome.error) json(400, { error: outcome.error });
    else json(200, { ok: true, id, approved: body.approved, plugin: pluginManager.getPluginStatus(id) ?? null });
    return true;
  }

  return false;
};

/**
 * Records a grant, or withdraws one (`hash` null). An unsigned plugin running
 * on a grant being withdrawn is turned off first, so a failure at either step
 * never leaves it running with no grant behind it; each failure says what
 * did and did not change. A signed plugin needs no grant and is left alone.
 */
function applyPluginGrant(id: string, hash: string | null): { changed: boolean; error?: string } {
  let turnedOff = false;
  if (hash === null && pluginManager.isLoaded(id) && pluginManager.getPluginTrust(id) !== "signed") {
    // A disable that reports false (no registry entry) while the plugin is
    // still loaded did not turn it off either, so the grant stays.
    let stillRunning = true;
    try { stillRunning = !pluginManager.disablePlugin(id) && pluginManager.isLoaded(id); }
    catch { /* a throw is a failed disable: stillRunning stays true */ }
    if (stillRunning) return { changed: false, error: "Plugin could not be turned off, so its approval was kept" };
    turnedOff = true;
  }
  try { setPluginGrant(id, hash); }
  catch {
    return turnedOff
      ? { changed: true, error: "Plugin was turned off, but its approval could not be withdrawn" }
      : { changed: false, error: "Plugin approval could not be saved" };
  }
  return { changed: true };
}
