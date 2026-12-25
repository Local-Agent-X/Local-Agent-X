import { sep } from "node:path";
import type { RouteHandler } from "../server-context.js";
import { jsonResponse, readBody, safeErrorMessage } from "../server-utils.js";
import type { FactKind } from "../memory/index.js";
import { handleMemoryAtlasRoutes } from "./memory-atlas.js";
import { handleMemoryUpkeepRoutes } from "./memory-upkeep.js";

type RouteArgs = Parameters<RouteHandler>;

// Ingest uploaded conversation files
async function ingestUploadedConversations(
  req: RouteArgs[2],
  ctx: RouteArgs[4],
  json: (status: number, data: unknown) => void,
): Promise<boolean> {
  const contentType = req.headers["content-type"] || "";
  if (!contentType.includes("multipart/form-data")) { json(400, { error: "Multipart form data required" }); return true; }
  try {
    const { mkdirSync, writeFileSync, unlinkSync } = await import("fs");
    const { join } = await import("path");
    const { tmpdir } = await import("os");
    // Read multipart body — capped so a single large POST can't pin the
    // whole upload in RSS and OOM the process (the binary string-split parser
    // below already doubles the footprint).
    const maxBytes = ctx.config.maxUploadBytes;
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      total += (chunk as Buffer).length;
      if (total > maxBytes) { json(413, { error: "Upload too large" }); return true; }
      chunks.push(chunk as Buffer);
    }
    const body = Buffer.concat(chunks);
    const boundary = contentType.match(/boundary=(?:"([^"]+)"|([^\s;]+))/)?.[1] || contentType.match(/boundary=(?:"([^"]+)"|([^\s;]+))/)?.[2];
    if (!boundary) { json(400, { error: "No boundary in content-type" }); return true; }
    // Parse multipart to extract files
    const tmpDir = join(tmpdir(), "lax-ingest-" + Date.now());
    mkdirSync(tmpDir, { recursive: true });
    const files: string[] = [];
    const parts = body.toString("binary").split("--" + boundary).filter(p => p.includes("filename="));
    for (const part of parts) {
      const nameMatch = part.match(/filename="([^"]+)"/);
      if (!nameMatch) continue;
      const filename = nameMatch[1].replace(/[^a-zA-Z0-9._-]/g, "_");
      const headerEnd = part.indexOf("\r\n\r\n");
      if (headerEnd < 0) continue;
      const fileContent = part.slice(headerEnd + 4).replace(/\r\n$/, "").replace(/--\r\n$/, "").replace(/--$/, "");
      const filePath = join(tmpDir, filename);
      writeFileSync(filePath, fileContent, "binary");
      files.push(filePath);
    }
    if (files.length === 0) { json(400, { error: "No files found in upload" }); return true; }
    // Run ingest
    const { ingestConversations } = await import("../conversation/ingest.js");
    const result = await ingestConversations(ctx.memoryIndex, tmpDir);
    // Clean up temp files
    for (const f of files) try { unlinkSync(f); } catch {}
    try { const { rmSync } = await import("fs"); rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    json(200, result);
  } catch (e) {
    json(500, { error: "Ingest failed: " + (e as Error).message });
  }
  return true;
}

// Ingest from a local directory path
async function ingestConversationFolder(
  req: RouteArgs[2],
  ctx: RouteArgs[4],
  json: (status: number, data: unknown) => void,
): Promise<boolean> {
  let body: Record<string, unknown>;
  try { body = JSON.parse(await readBody(req)); } catch { json(400, { error: "Invalid JSON body" }); return true; }
  const path = body.path as string;
  if (!path) { json(400, { error: "path required" }); return true; }
  // The folder is refused when it holds credentials or is the app's own data
  // dir, by whatever name the path gives it (memory-ingest-root.ts).
  const { resolveIngestRoot } = await import("./memory-ingest-root.js");
  const ingest = resolveIngestRoot(path);
  if ("refused" in ingest) {
    if (ingest.refused === "not-accessible") json(400, { error: "path not accessible" });
    else json(403, { error: "Refusing to ingest a sensitive or app-internal directory" });
    return true;
  }
  const realRoot = ingest.root;
  try {
    const { ingestConversations } = await import("../conversation/ingest.js");
    const result = await ingestConversations(ctx.memoryIndex, realRoot);
    json(200, result);
  } catch (e) {
    json(500, { error: "Ingest failed: " + safeErrorMessage(e) });
  }
  return true;
}

export const handleMemoryRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  if (method === "GET" && url.pathname === "/api/memory/search") {
    const query = url.searchParams.get("q") || "";
    if (!query) { json(400, { error: "q parameter required" }); return true; }
    json(200, await ctx.memoryIndex.search(query));
    return true;
  }

  if (method === "GET" && url.pathname === "/api/memory/stats") {
    json(200, ctx.memoryIndex.getStats());
    return true;
  }

  if (await handleMemoryUpkeepRoutes(method, url, req, res, ctx, role)) return true;
  if (await handleMemoryAtlasRoutes(method, url, req, res, ctx, role)) return true;

  // [chat-diag] frontend → server log sink. Browser console.logs don't
  // persist to disk and asking non-technical users to open DevTools is a
  // non-starter. Frontend diag breadcrumbs POST here and the message is
  // routed through console.log so it lands in ~/.lax/logs/server.log
  // (via the global console override in src/index.ts). Remove after the
  // fresh-install chat bug is rooted out. Path is namespaced under
  // /api/diag so future temporary instrumentation can colocate.
  if (method === "POST" && url.pathname === "/api/diag/log") {
    try {
      const body = JSON.parse(await readBody(req)) as { tag?: string; message?: string };
      const tag = typeof body.tag === "string" ? body.tag : "diag";
      const message = typeof body.message === "string" ? body.message : "";
      console.log(`[${tag}] frontend ${message}`);
      json(200, { ok: true });
    } catch { json(400, { error: "Invalid body" }); }
    return true;
  }

  // What's set up and what isn't — the read side of in-app repair.
  //
  // The live probe is authoritative; the installer's report only supplies the
  // REASON. A machine that degraded at install time but has since had Ollama
  // installed by hand must report clean, so this never answers from the report
  // alone. An indeterminate probe yields `null` (unknown), not `true` — a
  // transient blip must not manufacture a permanent "broken" banner.
  if (method === "GET" && url.pathname === "/api/setup/status") {
    try {
      const { buildDegradedList, readInstallReport, isFullySetUp, probeEmbeddingsDegraded } =
        await import("../server/setup-status.js");
      const embeddingsDegraded = await probeEmbeddingsDegraded();
      const installReport = readInstallReport(ctx.dataDir);
      const components = buildDegradedList(embeddingsDegraded, installReport);
      json(200, {
        ok: true,
        ready: isFullySetUp(components),
        components,
        hardwareProfile: installReport?.hardwareProfile ?? null,
      });
    } catch (e) {
      json(500, { error: "Setup status check failed: " + safeErrorMessage(e) });
    }
    return true;
  }

  if (method === "GET" && url.pathname === "/api/memory/recall") {
    const entity = url.searchParams.get("entity") || undefined;
    const kind = url.searchParams.get("kind") as FactKind | undefined;
    const since = url.searchParams.get("since");

    let facts;
    if (entity) {
      facts = ctx.memoryIndex.recallByEntity(entity);
    } else if (kind) {
      facts = ctx.memoryIndex.recallByKind(kind);
    } else if (since) {
      facts = ctx.memoryIndex.recallByTime(new Date(since));
    } else {
      json(400, { error: "Provide entity, kind, or since parameter" }); return true;
    }
    json(200, facts);
    return true;
  }

  if (method === "GET" && url.pathname === "/api/memory/important") {
    const raw = parseInt(url.searchParams.get("limit") || "20", 10);
    const limit = Math.min(100, Math.max(1, isNaN(raw) ? 20 : raw));
    const items = ctx.memoryIndex.topImportantFacts(limit).map(({ fact, importance }) => ({
      id: fact.id,
      content: fact.content,
      kind: fact.kind,
      entities: fact.entities,
      timestamp: fact.timestamp,
      score: importance.score,
      level: importance.level,
      factors: importance.factors,
    }));
    json(200, { items });
    return true;
  }

  if (method === "POST" && url.pathname === "/api/memory/ingest") return ingestUploadedConversations(req, ctx, json);
  if (method === "POST" && url.pathname === "/api/memory/ingest-path") return ingestConversationFolder(req, ctx, json);

  return false;
};
