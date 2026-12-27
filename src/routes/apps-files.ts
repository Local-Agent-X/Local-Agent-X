/**
 * The files inside one app's folder (workspace/apps/<id>/): list them, read one.
 * Called from handleAppRoutes (apps.ts). The workspace-root listing is
 * workspace-files.ts.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { confineToDir } from "../security/layer/index.js";
import { corsHeaders } from "../server-utils.js";

type Json = (status: number, data: unknown) => void;

export function handleAppFileListRoute(method: string, appPath: string, json: Json, workspaceDir: string): boolean {
  // List files in a workspace app directory
  const filesMatch = appPath.match(/^\/api\/apps\/([a-zA-Z0-9_-]+)\/files$/);
  if (method === "GET" && filesMatch) {
    const id = filesMatch[1];
    const appDir = resolve(workspaceDir, "apps", id);
    // Not listed where nothing in it is served: an app folder that is a link into the app's own data.
    if (!existsSync(appDir) || confineToDir(appDir, ".") === null) { json(404, { error: "App directory not found" }); return true; }
    try {
      const files: string[] = [];
      const scan = (dir: string, prefix: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
          const rel = prefix ? prefix + "/" + entry.name : entry.name;
          if (entry.isDirectory()) { scan(join(dir, entry.name), rel); }
          else { files.push(rel); }
        }
      };
      scan(appDir, "");
      json(200, files);
    } catch (e) { json(500, { error: (e as Error).message }); }
    return true;
  }

  return false;
}

export function handleAppFileReadRoute(
  method: string,
  appPath: string,
  req: IncomingMessage,
  res: ServerResponse,
  json: Json,
  workspaceDir: string,
): boolean {
  // Read a single file from a workspace app directory
  const fileMatch = appPath.match(/^\/api\/apps\/([a-zA-Z0-9_-]+)\/files\/(.+)$/);
  if (method === "GET" && fileMatch) {
    const id = fileMatch[1];
    const filename = decodeURIComponent(fileMatch[2]);
    const appDir = resolve(workspaceDir, "apps", id);
    // Symlink-safe containment + sensitive-path refusal (a bare startsWith()
    // admitted sibling-prefix dirs and followed planted symlinks on read).
    const filePath = confineToDir(appDir, filename);
    if (!filePath) { json(403, { error: "Path traversal blocked" }); return true; }
    if (!existsSync(filePath)) { json(404, { error: "File not found" }); return true; }
    try {
      const content = readFileSync(filePath, "utf-8");
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", ...(req ? corsHeaders(req) : {}) });
      res.end(content);
    } catch (e) { json(500, { error: (e as Error).message }); }
    return true;
  }

  return false;
}
