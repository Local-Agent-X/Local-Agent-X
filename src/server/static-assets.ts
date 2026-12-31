import { existsSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { corsHeaders, jsonResponse } from "../server-utils.js";
import { confineToDir } from "../security/layer/index.js";
import { getPageBundle, stampAssetTags } from "./static-bundle.js";
import { verifyAgentFileSignature, verifyServedMediaSignature } from "./agent-file-links.js";
import type { LAXConfig } from "../types.js";
import { UI_PAGE_PERMISSIONS_POLICY, uiPageCsp } from "./app-serving-policy.js";
import { serveDocumentView } from "./document-view.js";
import { LOCAL_FILES_PREFIX, serveLocalFile } from "./local-files.js";
import { sendFileOrRange } from "./byte-range.js";
import { servedMediaFile } from "./served-media-path.js";
import { isOperatorToken } from "./ws-operator-auth.js";
import { VIDEO_EXTS } from "../tools/shared/media-formats.js";
import { fileIsOfKind } from "../tools/shared/media-kind.js";

const UPLOAD_CONTENT_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp", pdf: "application/pdf", txt: "text/plain", json: "application/json", csv: "text/csv", md: "text/markdown", rtf: "application/rtf", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", doc: "application/msword", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", xls: "application/vnd.ms-excel", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", ppt: "application/vnd.ms-powerpoint" };
const MEDIA_CONTENT_TYPES: Record<string, string> = { mp4: "video/mp4", webm: "video/webm", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml" };
const FILE_CONTENT_TYPES: Record<string, string> = { docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", pdf: "application/pdf", txt: "text/plain", json: "application/json", csv: "text/csv", md: "text/markdown", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", mp4: "video/mp4", webm: "video/webm", mp3: "audio/mpeg", html: "text/html", css: "text/css", js: "application/javascript" };
/** A file a player would be given as a video that is none (media-kind.ts). A tool
 *  that shows a video checks it too; the file can be changed after that. */
const isNoVideo = (file: string, ext: string): boolean => VIDEO_EXTS.has(ext.toLowerCase()) && !fileIsOfKind("video", file);
const INLINEABLE_FILES = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "pdf", "txt", "json", "csv", "md", "html", "css", "js", "mp4", "webm"]);

// Workspace media can be agent-written, and an SVG is a document that runs
// script. Opened on this (the UI's) origin it must have no origin and no script.
const MEDIA_SVG_CSP = "sandbox; script-src 'none'";

// Agent-written documents on the agent origin get no origin at all: their
// scripts run, but they cannot read another file there, keep storage, or
// navigate the frame above them. The UI (any loopback port) may frame them.
const AGENT_FILE_FRAMING = "frame-ancestors 'self' http://127.0.0.1:* http://localhost:*";
const AGENT_FILE_HTML_CSP = `sandbox allow-scripts allow-modals allow-downloads allow-popups allow-popups-to-escape-sandbox; ${AGENT_FILE_FRAMING}`;
const AGENT_FILE_SVG_CSP = `sandbox; script-src 'none'; ${AGENT_FILE_FRAMING}`;

export function serveProtectedAssets(method: string, url: URL, req: IncomingMessage, res: ServerResponse, config: LAXConfig, dataDir: string): boolean {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  if (method !== "GET") return false;
  if (!["/uploads/", "/videos/", "/images/", "/brands/", "/skins/", LOCAL_FILES_PREFIX].some(route => url.pathname.startsWith(route))) return false;

  const authorization = req.headers.authorization || "";
  const provided = (authorization.startsWith("Bearer ") ? authorization.slice(7) : "") || url.searchParams.get("token") || "";
  const operatorOk = isOperatorToken(provided, config.authToken);
  // A link the UI opens in a window carries this one file's signature
  // (routes/artifacts.ts openUrl), never the operator token.
  const signedOk = verifyServedMediaSignature(config.authToken, url.pathname, url.searchParams.get("sig") || "");
  if (!operatorOk && !signedOk) { json(401, { error: "Authentication required" }); return true; }

  if (url.pathname.startsWith("/uploads/")) {
    const filename = url.pathname.replace("/uploads/", "");
    if (/[^a-zA-Z0-9._-]/.test(filename)) { json(400, { error: "Invalid filename" }); return true; }
    const file = servedMediaFile(url.pathname, config.workspace, join(dataDir, "uploads"));
    if (!file) { json(403, { error: "Path traversal blocked" }); return true; }
    if (!existsSync(file)) { json(404, { error: "File not found" }); return true; }
    if (url.searchParams.get("view") === "html") { void serveDocumentView(file, res); return true; }
    const ext = (filename.split(".").pop() || "").toLowerCase();
    if (isNoVideo(file, ext)) { json(415, { error: "Not a video" }); return true; }
    const headers: Record<string, string> = { ...corsHeaders(req), "Content-Type": UPLOAD_CONTENT_TYPES[ext] || "application/octet-stream", "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" };
    // Documents staged by send_file download rather than render inline — same
    // inlineable-vs-attachment split /files/ applies below.
    if (!INLINEABLE_FILES.has(ext)) headers["Content-Disposition"] = `attachment; filename="${filename}"`;
    if (ext === "svg") headers["Content-Security-Policy"] = "script-src 'none'";
    sendFileOrRange(req, res, file, headers); return true;
  }
  for (const library of ["brands", "skins"] as const) {
    if (url.pathname.startsWith(`/${library}/`)) { serveLibraryFile(library, url, req, res, dataDir); return true; }
  }
  // A file outside the workspace, for the operator only: a signed link names a
  // served media file, never this.
  if (url.pathname.startsWith(LOCAL_FILES_PREFIX)) {
    if (!operatorOk) { json(401, { error: "Authentication required" }); return true; }
    serveLocalFile(url, req, res);
    return true;
  }
  for (const prefix of ["/videos/", "/images/"] as const) {
    if (url.pathname.startsWith(prefix)) {
      const file = servedMediaFile(url.pathname, config.workspace, join(dataDir, "uploads"));
      if (!file) { json(403, { error: "Path traversal blocked" }); return true; }
      if (existsSync(file)) {
        const ext = file.split(".").pop() || "";
        if (isNoVideo(file, ext)) { json(415, { error: "Not a video" }); return true; }
        const headers: Record<string, string> = { "Content-Type": MEDIA_CONTENT_TYPES[ext] || "application/octet-stream", "X-Content-Type-Options": "nosniff" };
        if (ext === "svg") headers["Content-Security-Policy"] = MEDIA_SVG_CSP;
        // A video plays in pieces as it arrives (byte-range.ts).
        sendFileOrRange(req, res, file, headers);
        return true;
      }
      json(404, { error: "File not found", path: url.pathname, checked: file, workspace: config.workspace });
      return true;
    }
  }
  return false;
}

/** A file of a brand (tools/shared/brand-store.ts) or a skin
 *  (skins/skin-store.ts), for the Settings page and the skin layer:
 *  /brands/<slug>/<file>, /skins/<slug>/<file>. Pictures and videos show
 *  inline (an SVG with no script, a video in pieces); anything else, a skin's
 *  effect code included, downloads and never runs on this origin. Not cached:
 *  a replaced logo or background keeps its name. */
function serveLibraryFile(library: "brands" | "skins", url: URL, req: IncomingMessage, res: ServerResponse, dataDir: string): void {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  const [slug, filename, ...rest] = url.pathname.slice(library.length + 2).split("/");
  if (!slug || !filename || rest.length || /[^a-z0-9-]/.test(slug) || /[^a-zA-Z0-9._-]/.test(filename) || filename.startsWith(".")) {
    json(400, { error: "Invalid file" });
    return;
  }
  const file = confineToDir(join(dataDir, library, slug), filename);
  if (!file) { json(403, { error: "Path traversal blocked" }); return; }
  if (!existsSync(file)) { json(404, { error: "File not found" }); return; }
  const ext = (filename.split(".").pop() || "").toLowerCase();
  const shown = /^(image|video)\//.test(MEDIA_CONTENT_TYPES[ext] ?? "");
  const headers: Record<string, string> = {
    ...corsHeaders(req), "Content-Type": (shown ? MEDIA_CONTENT_TYPES[ext] : UPLOAD_CONTENT_TYPES[ext]) || "application/octet-stream",
    "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff",
  };
  if (!shown) headers["Content-Disposition"] = `attachment; filename="${filename}"`;
  if (ext === "svg") headers["Content-Security-Policy"] = MEDIA_SVG_CSP;
  sendFileOrRange(req, res, file, headers);
}

/** Workspace files, served ONLY on the agent origin (agent-origin.ts). The
 *  request must carry the signature the UI origin's /files redirect minted for
 *  exactly this path; the operator token is never accepted here. */
export function serveAgentFile(method: string, url: URL, req: IncomingMessage, res: ServerResponse, config: LAXConfig): boolean {
  if (method !== "GET" || !url.pathname.startsWith("/files/")) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  const filePath = decodeURIComponent(url.pathname.slice(7));
  if (!verifyAgentFileSignature(config.authToken, filePath, url.searchParams.get("sig") || "")) { json(401, { error: "Authentication required" }); return true; }
  const file = confineToDir(resolve(config.workspace), filePath);
  if (!file || filePath.includes("\x00")) { json(403, { error: "Path traversal blocked" }); return true; }
  if (!existsSync(file)) { json(404, { error: "File not found" }); return true; }
  if (url.searchParams.get("view") === "html") { void serveDocumentView(file, res); return true; }
  const ext = (file.split(".").pop() || "").toLowerCase();
  const filename = file.split(/[/\\]/).pop() || "download";
  // no-referrer: the signature in this URL stays off every request the document makes.
  const headers: Record<string, string> = { "Content-Type": FILE_CONTENT_TYPES[ext] || "application/octet-stream", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };
  if (!INLINEABLE_FILES.has(ext)) headers["Content-Disposition"] = `attachment; filename="${filename}"`;
  if (ext === "html") headers["Content-Security-Policy"] = AGENT_FILE_HTML_CSP;
  if (ext === "svg") headers["Content-Security-Policy"] = AGENT_FILE_SVG_CSP;
  sendFileOrRange(req, res, file, headers); return true;
}

/** `filesOrigin` answers where workspace files are served (agent-origin.ts
 *  agentOrigin); asked only for a page, whose policy names it. */
export function servePublicAsset(method: string, url: URL, req: IncomingMessage, res: ServerResponse, publicDir: string, filesOrigin: () => string): boolean {
  if (method !== "GET") return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  const bundleMatch = url.pathname.match(/^\/js\/_bundle\/([a-z0-9_-]+)\.js$/i);
  if (bundleMatch) {
    const bundle = getPageBundle(bundleMatch[1], publicDir);
    if (bundle) {
      res.writeHead(200, { ...corsHeaders(req), "Content-Type": "application/javascript", "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" });
      res.end(bundle.body);
      return true;
    }
  }
  const file = url.pathname === "/" || url.pathname === "/index.html" || url.pathname === "/app.html" ? join(publicDir, "app.html") : join(publicDir, url.pathname);
  if (relative(publicDir, resolve(file)).startsWith("..")) { json(403, { error: "Path traversal blocked" }); return true; }
  if (!existsSync(file)) return false;
  const stat = statSync(file);
  if (!stat.isFile()) return false;
  const ext = file.split(".").pop() || "";
  const contentTypes: Record<string, string> = { html: "text/html", css: "text/css", js: "application/javascript", json: "application/json", svg: "image/svg+xml", png: "image/png", ico: "image/x-icon", webp: "image/webp" };
  const headers: Record<string, string> = { "Content-Type": contentTypes[ext] || "application/octet-stream" };
  if (ext === "html") {
    const page = (file.split(/[/\\]/).pop() || "").replace(/\.html$/i, "");
    // Only settings frames a UI page (account.html).
    const framable = page === "account";
    headers["Content-Security-Policy"] = uiPageCsp({ filesOrigin: filesOrigin(), framable });
    headers["X-Content-Type-Options"] = "nosniff"; headers["X-Frame-Options"] = framable ? "SAMEORIGIN" : "DENY"; headers["Referrer-Policy"] = "no-referrer"; headers["Permissions-Policy"] = UI_PAGE_PERMISSIONS_POLICY;
    headers["Cache-Control"] = "no-cache, must-revalidate"; headers["Pragma"] = "no-cache";
    const raw = readFileSync(file, "utf-8");
    const bundle = getPageBundle(page, publicDir, raw);
    // Stamp remaining asset tags (css/vendor/module js) with ?v=<mtime> so the
    // immutable branch below applies to them. HTML stays no-cache, so a changed
    // file re-stamps on the very next page load.
    res.writeHead(200, headers); res.end(stampAssetTags(bundle ? bundle.rewrittenHtml : raw, publicDir)); return true;
  }
  // Non-HTML static assets. mtime-stamped URLs (?v=, written by stampAssetTags
  // or the bundler) are content-addressed → cache forever. Unstamped URLs
  // (CSS url() refs like the hero mask, /manifest.json, favicons) revalidate
  // via ETag — a 304 costs one loopback round trip instead of a re-download.
  const etag = `W/"${Math.round(stat.mtimeMs).toString(36)}-${stat.size.toString(36)}"`;
  headers["ETag"] = etag;
  headers["Cache-Control"] = url.searchParams.has("v") ? "public, max-age=31536000, immutable" : "no-cache";
  if (req.headers["if-none-match"] === etag) { res.writeHead(304, headers); res.end(); return true; }
  res.writeHead(200, headers); res.end(readFileSync(file)); return true;
}
