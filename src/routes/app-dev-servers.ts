/**
 * The routes that control an app's dev server (its backend, or a framework
 * app's dev server): list the running ones, stop one, restart one. Called from
 * handleAppRoutes (apps.ts). A dev server runs from its app's first open until
 * it is stopped on purpose (src/tools/dev-server.ts), so the Apps view lists
 * them with a Stop: nothing stops one on a timer.
 */
import type { ServerContext } from "../server-context.js";
import { readDevServerRecord, registerDevServer, listRunningDevServers, stopDevServer } from "../tools/dev-server.js";
import { awaitDevServerCage } from "../tools/dev-server-tools.js";

export async function handleAppDevServerRoutes(
  method: string,
  appPath: string,
  json: (status: number, data: unknown) => void,
  ctx: ServerContext,
): Promise<boolean> {
  // Every app dev server running now: the Apps view lists them, each with a
  // Stop, since nothing stops one on a timer.
  if (method === "GET" && appPath === "/api/dev-servers") {
    json(200, listRunningDevServers()); return true;
  }

  // Stop an app's dev server on purpose. It stays down across a LAX restart;
  // opening the app starts it again.
  if (method === "POST" && appPath.match(/^\/api\/apps\/[a-zA-Z0-9_-]+\/stop-backend$/)) {
    const id = appPath.split("/")[3];
    if (!readDevServerRecord(id)) { json(404, { error: "This app has no dev server to stop." }); return true; }
    stopDevServer(id);
    ctx.broadcastAll({ type: "settings_changed", settings: { devServers: true } });
    json(200, { ok: true }); return true;
  }

  // Restart a Tier-1.5 backend dev server. Backend SOURCE edits don't take
  // effect until the dev server restarts (it keeps running once started, so
  // X-ing out and reopening doesn't bounce it). registerDevServer reads the persisted
  // command/port/cwd and does a clean kill-then-restart, rewriting the record
  // with the fresh session — no stop+ensure race. Its new start can be refused
  // by a Windows cage that is not ready yet, so the cage is waited for first:
  // a refusal then leaves the running backend as it was.
  if (method === "POST" && appPath.match(/^\/api\/apps\/[a-zA-Z0-9_-]+\/restart-backend$/)) {
    const id = appPath.split("/")[3];
    const rec = readDevServerRecord(id);
    if (!rec) { json(404, { error: "This app has no backend dev server to restart." }); return true; }
    const cage = await awaitDevServerCage();
    if (!cage.ready) { json(503, { error: cage.reason }); return true; }
    const r = registerDevServer({ appId: id, command: rec.command, port: rec.port, cwd: rec.cwd || undefined });
    if (!r.ok) { json(500, { error: r.error }); return true; }
    json(200, { ok: true, port: r.port, restarted: r.restarted }); return true;
  }

  return false;
}
