/**
 * GET /api/session-folder?session=<id> — the folder a chat works in.
 *
 * The chat's terminal opens there (public/js/terminal-panel.js): its own copy
 * of the project when it has one, else its project folder; an App IDE
 * session's app folder. `{ folder: null }` for a chat with none, which opens
 * in the app's own folder as every terminal used to.
 *
 * Read from the session's record, so it answers between turns and after a
 * restart, when no work root is stamped. Reading it stamps nothing. A code
 * session with no record yet (opened in a folder, nothing sent) names its
 * folder's project as `&project=<id>`, so its terminal and its chips are
 * already about that folder.
 *
 * GET /api/session-folder/git?session=<id> — that folder and, when it is a git
 * repository, the branch it is on (a short commit, `detached`, when on none).
 * The composer's folder and branch chips show it (public/js/chat-scope-chips.js).
 * Read-only: nothing here changes a branch.
 *
 * GET /api/session-folder/docs?session=<id> — the project's documents the
 * owner reads: the markdown at its root and in spec/ and twins/ (a /greenfield
 * project's spec, plan, constitution and ledger). GET
 * /api/session-folder/doc?session=<id>&path=<rel> — one of them, as text. The
 * side panel's Overview lists and shows them (public/js/side-overview.js): a
 * build wrote its spec and plan and the owner had no way to read them but to
 * ask (2026-11-25).
 *
 * GET /api/session-folder/processes?session=<id> — the background programs the
 * chat started (process_start: a dev server, a Gradle build) that are still
 * running. The Overview's Background lists them beside its builds: it counted
 * only builds and delegated agents, so a chat said a build was running in the
 * background while the panel said there was none (2026-11-30).
 *
 * GET /api/session-folder/processes/<pid>?session=<id> — one of them: its
 * whole command, where it runs, when it started and the end of what it
 * printed. POST …/processes/<pid>/stop?session=<id> — the owner ends it. The
 * row showed the first 70 characters of a command and opening it did nothing
 * (2026-12-11).
 *
 * GET /api/session-folder/file?session=<id>&path=<path> — a text file in the
 * chat's folder or the workspace, for a tool card's path link: the card named
 * the file it read or edited and nothing opened it (2026-12-11). A sensitive
 * file (a key, a .env) is refused, as its diff is never shown.
 *
 * GET /api/session-folder/context?session=<id>&window=<tokens> — what the
 * conversation the model is sent is spent on (context-manager/context-breakdown.ts),
 * the view sized for the window the meter last reported.
 */
import { displayCopy } from "../session/display-copy.js";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { RouteHandler, ServerContext } from "../server-context.js";
import { isValidSessionId, jsonResponse } from "../server-utils.js";
import { sessionFolderFor, type ProjectFolderSession } from "../session/project-folder.js";
import { commitOf, currentBranch } from "../publish-review/git-queries.js";
import { confineToDir } from "../security/layer/file-access.js";
import { SESSIONS, killSession, tailLines, type ProcessSession } from "../tools/process-session.js";
import { applyCheckpoint } from "../context-manager/checkpoint-history.js";
import { sanitizeHistory } from "../providers/sanitize.js";
import { contextBreakdown } from "../context-manager/context-breakdown.js";
import { isSensitivePath } from "../data-lineage/index.js";
import { workspaceRoot } from "../config.js";
import type { IncomingMessage, ServerResponse } from "node:http";

/** Lines of a program's output the detail shows. */
const OUTPUT_LINES = 80;

/** Where a project keeps the documents its owner reads, relative to its root. */
const DOC_DIRS = ["", "spec", "twins"];
const MAX_DOCS = 40;

function markdownIn(folder: string, dir: string): Array<{ path: string; size: number; modifiedAt: number }> {
  try {
    return readdirSync(join(folder, dir), { withFileTypes: true })
      .filter((e) => e.isFile() && /\.md$/i.test(e.name))
      .map((e) => {
        const rel = dir ? `${dir}/${e.name}` : e.name;
        const st = statSync(join(folder, rel));
        return { path: rel, size: st.size, modifiedAt: st.mtimeMs };
      });
  } catch {
    return []; // a project without that folder has no documents there
  }
}

function processOf(chatId: string, pid: string): ProcessSession | null {
  const p = SESSIONS.get(pid);
  return p && p.startedBy === chatId ? p : null;
}

function processDetail(p: ProcessSession) {
  return {
    id: p.sessionId, command: p.command, cwd: p.cwdHint ?? null, pid: p.pid, startedAt: p.startedAt,
    endsBy: p.endsBy ?? null, exitedAt: p.exitedAt, exitCode: p.exitCode,
    output: tailLines(displayCopy(p.stdout), OUTPUT_LINES), errors: tailLines(displayCopy(p.stderr), OUTPUT_LINES), truncated: p.truncated,
  };
}

/** /processes/<pid>[/stop]: one program the chat started, or the owner ending it. */
function handleProcess(method: string, rest: string, chatId: string, req: IncomingMessage, res: ServerResponse, ctx: ServerContext, role: string): boolean {
  const [pid, action] = rest.split("/");
  const stop = action === "stop";
  if ((action && !stop) || method !== (stop ? "POST" : "GET")) return false;
  const p = processOf(chatId, decodeURIComponent(pid ?? ""));
  if (!p) {
    jsonResponse(res, 404, { error: "This chat started no such program" }, req);
    return true;
  }
  if (!stop) {
    jsonResponse(res, 200, processDetail(p), req);
    return true;
  }
  if (role === "agent" || role === "readonly") {
    jsonResponse(res, 403, { error: "Only the owner stops a program from the panel; the agent uses process_kill." }, req);
    return true;
  }
  killSession(p);
  ctx.broadcastAll({ type: "settings_changed", settings: { processes: true } });
  jsonResponse(res, 200, { stopped: p.sessionId }, req);
  return true;
}

/** The most of a file the viewer shows. */
const MAX_FILE_BYTES = 2_000_000;

/** /file: a text file in the chat's folder or the workspace, or why not. */
function handleFile(chatId: string, url: URL, req: IncomingMessage, res: ServerResponse, ctx: ServerContext, role: string): void {
  // The agent reads files through its own tools, under their policy.
  if (role === "agent") {
    jsonResponse(res, 403, { error: "The file view is the owner's; the agent uses its read tool." }, req);
    return;
  }
  const rel = url.searchParams.get("path") ?? "";
  const folder = sessionFolderFor(folderAnchor(chatId, url, ctx));
  const roots = [folder, workspaceRoot()].filter((r): r is string => !!r);
  const file = rel ? roots.map((r) => confineToDir(r, rel)).find((f) => f !== null) ?? null : null;
  if (!file || isSensitivePath(file)) {
    jsonResponse(res, 404, { error: "That file is not one this chat can show" }, req);
    return;
  }
  try {
    const st = statSync(file);
    if (!st.isFile()) throw new Error("not a file");
    const buf = readFileSync(file);
    const text = buf.subarray(0, MAX_FILE_BYTES).toString("utf-8");
    if (text.includes("\u0000")) {
      jsonResponse(res, 415, { error: "Not a text file" }, req);
      return;
    }
    jsonResponse(res, 200, { path: file, text, truncated: buf.length > MAX_FILE_BYTES }, req);
  } catch {
    jsonResponse(res, 404, { error: "That file is not one this chat can show" }, req);
  }
}

/** The record a session's folder is read from: its own, or for a code session
 *  not saved yet, the project the request names. */
function folderAnchor(id: string, url: URL, ctx: ServerContext): ProjectFolderSession {
  const session = ctx.sessionStore.load(id);
  if (session) return { id, mode: session.mode, projectId: session.projectId, folder: session.folder };
  const project = url.searchParams.get("project");
  return project ? { id, mode: "code", projectId: project } : { id };
}

/** The branch a folder is on, for a folder with its own `.git` (the same rule
 *  as the agent's per-turn git line, so the chip and the agent agree). */
async function branchOf(folder: string): Promise<{ branch: string; detached: boolean } | null> {
  if (!existsSync(join(folder, ".git"))) return null;
  const branch = await currentBranch(folder);
  if (branch) return { branch, detached: false };
  const commit = await commitOf(folder, "HEAD");
  return commit ? { branch: commit.slice(0, 7), detached: true } : null;
}

/** /context: what the conversation the model is sent is spent on. */
function handleContext(chatId: string, url: URL, req: IncomingMessage, res: ServerResponse, ctx: ServerContext): void {
  const session = ctx.sessionStore.load(chatId);
  const window = Number(url.searchParams.get("window"));
  const view = session ? applyCheckpoint(sanitizeHistory(session.messages), session.compactionCheckpoint, window > 0 ? window : undefined) : [];
  jsonResponse(res, 200, { messages: view.length, ...contextBreakdown(view) }, req);
}

export const handleSessionFolderRoute: RouteHandler = async (method, url, req, res, ctx, role) => {
  if (!url.pathname.startsWith("/api/session-folder")) return false;
  const sub = url.pathname.slice("/api/session-folder".length);
  const processRest = sub.startsWith("/processes/") ? sub.slice("/processes/".length) : null;
  if (processRest === null && (method !== "GET" || !["", "/git", "/docs", "/doc", "/processes", "/context", "/file"].includes(sub))) return false;
  const id = url.searchParams.get("session") ?? "";
  if (!isValidSessionId(id)) {
    jsonResponse(res, 400, { error: "Invalid session ID" }, req);
    return true;
  }
  if (processRest !== null) return handleProcess(method, processRest, id, req, res, ctx, role);
  if (sub === "/context") {
    handleContext(id, url, req, res, ctx);
    return true;
  }
  if (sub === "/file") {
    handleFile(id, url, req, res, ctx, role);
    return true;
  }
  if (sub === "/processes") {
    const processes = [...SESSIONS.values()]
      .filter((p) => p.startedBy === id && p.exitedAt === null)
      .map((p) => ({ id: p.sessionId, command: p.command, startedAt: p.startedAt }));
    jsonResponse(res, 200, { processes }, req);
    return true;
  }
  const folder = sessionFolderFor(folderAnchor(id, url, ctx));
  if (sub === "") {
    jsonResponse(res, 200, { folder: folder ?? null }, req);
    return true;
  }
  if (sub === "/git") {
    const git = folder ? await branchOf(folder) : null;
    jsonResponse(res, 200, { folder: folder ?? null, branch: git?.branch ?? null, detached: git?.detached ?? false }, req);
    return true;
  }
  if (sub === "/docs") {
    const docs = folder ? DOC_DIRS.flatMap((d) => markdownIn(folder, d)).slice(0, MAX_DOCS) : [];
    jsonResponse(res, 200, { folder: folder ?? null, docs }, req);
    return true;
  }
  const rel = url.searchParams.get("path") ?? "";
  const file = folder && /\.md$/i.test(rel) ? confineToDir(folder, rel) : null;
  if (!file) {
    jsonResponse(res, 404, { error: "No such document in this chat's project" }, req);
    return true;
  }
  try {
    jsonResponse(res, 200, { path: rel, text: readFileSync(file, "utf-8") }, req);
  } catch {
    jsonResponse(res, 404, { error: "No such document in this chat's project" }, req);
  }
  return true;
};
