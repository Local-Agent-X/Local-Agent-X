import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { parseMultipart, jsonResponse } from "../server-utils.js";
import { handleSessionRoutes, handleSecurityRoutes, handleSecurityDataGuardRoutes, handleMemoryRoutes, handleMemoryLearningRoutes, handleMemoryChangeRoutes, handleMemoryProblemRoutes, handleAgentRoutes, handleApprovalRoutes, handleInboxRoutes, handleAppChatGrantRoutes, handleCalendarRoutes, handleBrandRoutes, handleSkinRoutes, handleIssueRoutes, handleRunsRoutes, handleAppRoutes, handleSettingsRoutes, handleBridgeRoutes, handleChatRoutes, handleMcpRoutes, handleMcpServerRoutes, handleMcpServeRoutes, handleAutopilotRoutes, handleConnectorProxyRoutes, handleHealthRoutes, handleAccountRoutes, handleAiConnectionRoutes, handleArtifactRoutes, handleReplyPictureRoutes, handleSessionFolderRoute, handleChatToolCallRoute, handleBrowserHistoryRoutes, handleBrowserBookmarkRoutes, handleBrowserDenyReasonRoutes, handleHumanCheckRoutes } from "../routes/index.js";
import type { LAXConfig } from "../types.js";
import type { Role } from "../rbac.js";
import type { ServerContext } from "../server-context.js";
import { storeUpload, type StoredUpload } from "./upload-store.js";
import { handleUploadPartRoutes } from "./upload-parts.js";

const ROUTE_HANDLERS = [
  handleHealthRoutes, handleAccountRoutes, handleAiConnectionRoutes, handleSessionRoutes, handleChatRoutes,
  handleMemoryLearningRoutes, handleMemoryChangeRoutes, handleMemoryProblemRoutes, handleMemoryRoutes, handleSecurityRoutes, handleSecurityDataGuardRoutes, handleAgentRoutes, handleApprovalRoutes, handleInboxRoutes, handleCalendarRoutes, handleBrandRoutes, handleSkinRoutes, handleIssueRoutes,
  handleRunsRoutes, handleAppChatGrantRoutes, handleAppRoutes, handleBridgeRoutes, handleSettingsRoutes,
  handleMcpRoutes, handleMcpServerRoutes, handleMcpServeRoutes, handleAutopilotRoutes, handleConnectorProxyRoutes,
  handleArtifactRoutes, handleReplyPictureRoutes, handleSessionFolderRoute, handleChatToolCallRoute, handleBrowserHistoryRoutes, handleBrowserBookmarkRoutes,
  handleBrowserDenyReasonRoutes, handleHumanCheckRoutes,
];

export async function routeApiRequest(
  method: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ServerContext,
  requestRole: Role,
  config: LAXConfig,
  dataDir: string,
): Promise<boolean> {
  for (const handler of ROUTE_HANDLERS) {
    if (await handler(method, url, req, res, ctx, requestRole)) return true;
  }
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  if (await handleUploadPartRoutes(method, url, req, json, config, join(dataDir, "uploads"))) return true;
  if (method === "POST" && url.pathname === "/api/upload") {
    const uploadsDir = join(dataDir, "uploads");
    mkdirSync(uploadsDir, { recursive: true });
    const chunks: Buffer[] = [];
    let totalSize = 0;
    for await (const chunk of req) {
      totalSize += (chunk as Buffer).length;
      if (totalSize > config.maxUploadBytes) {
        json(413, { error: `File too large. Max ${Math.round(config.maxUploadBytes / 1048576)}MB.` });
        req.destroy();
        return true;
      }
      chunks.push(chunk as Buffer);
    }
    const contentType = req.headers["content-type"] || "";
    const boundaryMatch = contentType.match(/boundary=(?:"([^"]{1,70})"|([^\s;]{1,70}))/);
    if (!boundaryMatch) { json(400, { error: "Multipart form data required" }); return true; }
    const boundary = boundaryMatch[1] || boundaryMatch[2];
    if (!boundary || boundary.length > 70 || /[^\x20-\x7e]/.test(boundary)) {
      json(400, { error: "Invalid boundary" });
      return true;
    }
    const uploaded: StoredUpload[] = [];
    for (const part of parseMultipart(Buffer.concat(chunks), boundary)) {
      const stored = storeUpload(uploadsDir, part.filename, part.data);
      if (!stored.ok) { json(400, { error: stored.error }); return true; }
      uploaded.push(stored.file);
    }
    json(200, { files: uploaded });
    return true;
  }
  if (url.pathname === "/api/uploads/stats" && method === "GET") {
    const uploadsDir = join(dataDir, "uploads");
    let count = 0;
    let bytes = 0;
    if (existsSync(uploadsDir)) {
      for (const filename of readdirSync(uploadsDir)) {
        const stat = statSync(join(uploadsDir, filename));
        if (stat.isFile()) { count++; bytes += stat.size; }
      }
    }
    json(200, { count, bytes });
    return true;
  }
  if (url.pathname === "/api/uploads" && method === "DELETE") {
    const uploadsDir = join(dataDir, "uploads");
    let removed = 0;
    if (existsSync(uploadsDir)) {
      for (const filename of readdirSync(uploadsDir)) {
        const file = join(uploadsDir, filename);
        if (statSync(file).isFile()) { unlinkSync(file); removed++; }
      }
    }
    json(200, { removed });
    return true;
  }
  return false;
}
