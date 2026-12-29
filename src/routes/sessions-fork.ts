/**
 * POST /api/sessions/fork — a new session holding the source transcript up to
 * one message. With mode "code" the fork is a code session (session/mode.ts)
 * in the source's project folder: how a chat that turned into coding work
 * continues under the code prompt profile, since a session's mode is fixed at
 * creation and cannot be switched mid-conversation.
 *
 * With a `handoff` ({ toolCallId, folder, brief }: the agent's code_handoff
 * offer, named by its call and read from the stored chat, never from the
 * request) the code session opens on the repo the chat worked in, as that folder's
 * code-folder project, and starts from the brief the agent wrote instead of the
 * whole chat: the goal, what is done and left, decisions and constraints, not
 * the hundreds of turns (and an earlier compaction) that led there.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { checkpointStillCovering } from "../context-manager/checkpoint-history.js";
import { isHarnessRow } from "../harness-rows.js";
import type { ServerContext } from "../server-context.js";
import type { Session } from "../types.js";
import type { CodeHandoff } from "../tools/code-handoff-tool.js";
import { isSensitivePath, oldestArrivingRead, recordTextOfRunningRead } from "../data-lineage/index.js";
import { isAppPrivateData, openValidatedRead } from "../security/layer/index.js";
import { onDiskPath } from "../security/layer/on-disk-name.js";
import { pathIsWithin } from "../security/layer/path-within.js";
import { isValidSessionId, readBody, jsonResponse } from "../server-utils.js";
import { parseChatMode } from "../session/mode.js";
import { chatGoesOnFrom } from "../session/chat-goes-on.js";
import { storedHandoff } from "../session/stored-offer.js";
import { codeSessionFolder } from "../session/project-folder.js";
import { codeFolderProject } from "../agent-store/code-folder-project.js";

const MAX_BRIEF_BYTES = 200 * 1024;

/**
 * The handoff's folder and brief text, or why it cannot be used.
 *
 * Invariant: this route reads one kind of file, a brief the agent offered in
 * this chat (`handoff` is the stored offer, never the request's words), and only
 * when the chat's own file tools may read it now, it is no credential file, and
 * it is not the app's own data. A paired phone reaches this route and can read
 * the fork back, so a brief read on any other terms is a file handed to it. The
 * bytes come from the real path those checks were made on.
 */
function readHandoff(handoff: CodeHandoff, sourceId: string, security: ServerContext["security"]): { folder: string; brief: string; briefPath: string; changedAt: number } | { error: string } {
  const folder = codeSessionFolder(handoff.folder);
  if (!folder) return { error: "The handoff folder is not a folder on this computer." };
  const briefPath = resolve(folder, handoff.brief);
  if (!pathIsWithin(folder, briefPath)) return { error: "The handoff brief must be a file inside the folder." };
  const real = readablePath(briefPath, sourceId, security);
  if (!real || !readablePath(folder, sourceId, security)) return { error: "The handoff brief is not a file this chat may read." };
  try {
    const st = lstatSync(real);
    if (!st.isFile() || st.size > MAX_BRIEF_BYTES) return { error: "The handoff brief is missing or too large." };
    const { fd, canonicalPath } = openValidatedRead(real, sourceId);
    try {
      // A folder on the way swapped for a link since the checks leads elsewhere.
      if (canonicalPath !== real) return { error: "The handoff brief could not be read." };
      const brief = readFileSync(fd, "utf-8");
      // Read after the text, so no change in it is newer than these. ctime too: a
      // file copied or moved here with an old time was still put here just now.
      const { mtimeMs, ctimeMs } = fstatSync(fd);
      return { folder, briefPath, brief, changedAt: Math.max(mtimeMs, ctimeMs) };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { error: "The handoff brief could not be read." };
  }
}

/** The coarsest step a file's time is kept in (FAT: two seconds). */
const FILE_TIME_STEP_MS = 2000;

/**
 * May a command that reads a sensitive file, still running since `began`, have
 * written into a file last changed at `changedAt`? Only one changed since it
 * began, give or take the step of a coarse file time. A time that is missing
 * says nothing against it, so then it may.
 */
export function changedSinceReadBegan(changedAt: number, began: number | undefined): boolean {
  if (began === undefined) return false;
  return !(changedAt > 0) || !(began > 0) || changedAt + FILE_TIME_STEP_MS >= began;
}

/** The real path of `path` when the chat's file tools may read it and it holds
 *  neither credentials nor the app's own data; null otherwise. The gate alone is
 *  not enough: it lets the agent read a .env (its values masked on the way to
 *  the model) and the app's data dir (its access token is in config.json). */
function readablePath(path: string, sessionId: string, security: ServerContext["security"]): string | null {
  const decision = security.evaluateFilePath("read", path, sessionId);
  const real = decision.allowed ? decision.canonicalPath : undefined;
  if (!real || [path, real, onDiskPath(real)].some(isSensitivePath)) return null;
  return isAppPrivateData(real) ? null : real;
}

/** Where the chat's offers are: its transcript, and the log of a turn still
 *  running, whose button is up before its rows join the transcript. */
async function offersOnRecord(source: Session): Promise<Session["messages"]> {
  const { liveConversationOf } = await import("../canonical-loop/index.js");
  return [...source.messages, ...(liveConversationOf(source.id) ?? [])];
}

export async function handleSessionFork(req: IncomingMessage, res: ServerResponse, ctx: ServerContext): Promise<void> {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  let body: Record<string, unknown>;
  try { body = JSON.parse(await readBody(req)); } catch { json(400, { error: "Invalid JSON" }); return; }
  const sourceId = String(body.sessionId || "");
  const atIndex = typeof body.atIndex === "number" ? body.atIndex : -1;
  if (!sourceId || !isValidSessionId(sourceId)) { json(400, { error: "Invalid session ID" }); return; }
  // Fork persists a slice of the transcript — flush the bridge so the fork
  // can't miss the source's last turn.
  await ctx.flushSession(sourceId);
  const source = ctx.getOrCreateSession(sourceId);
  if (atIndex < 0 || atIndex >= source.messages.length) { json(400, { error: "Invalid message index" }); return; }
  const mode = parseChatMode(body.mode);
  const posted = (body.handoff ?? {}) as { folder?: unknown; brief?: unknown; toolCallId?: unknown };
  const callId = typeof posted.toolCallId === "string" && posted.toolCallId ? posted.toolCallId : undefined;
  const wanted = mode === "code" && body.handoff !== undefined;
  // The request only says which offer: its folder and brief are the stored ones. The
  // agent's code_handoff call makes every offer, so one with no call on record is refused.
  const offered = wanted ? storedHandoff(await offersOnRecord(source), sourceId, { callId }, posted) : null;
  if (wanted && !offered) { json(409, { error: "This handoff could not be found in its chat. Ask for it again there." }); return; }
  const handoff = offered ? readHandoff(offered, sourceId, ctx.security) : null;
  // Asked in the same step as the read of the file: what such a command wrote
  // into the brief by now is in the text, whatever becomes of the command next.
  const briefMayHoldRead = handoff !== null && !("error" in handoff) && changedSinceReadBegan(handoff.changedAt, oldestArrivingRead(sourceId));
  if (handoff && "error" in handoff) { json(400, { error: handoff.error }); return; }
  const forkId = `fork-${randomBytes(8).toString("hex")}`;
  // Never end a fork on a harness row: a nudge is not a message the user
  // could have clicked, and a fork ending there would open with the
  // harness's own instruction as its last turn.
  let sliceEnd = atIndex + 1;
  while (sliceEnd > 0 && isHarnessRow(source.messages[sliceEnd - 1])) sliceEnd--;
  // A handoff opens on the brief, as the leading system row compaction uses.
  // The row's path is read back by what surrounds it (context-manager/opening-rows.ts),
  // so the title may not hold a line break or the quote that ends it.
  const titled = source.title.replace(/\s*[\r\n\u2028\u2029]+\s*/g, " ").replace(/"/g, "'");
  const forkedMessages = handoff
    ? [{ role: "system", content: `[HANDOFF from the chat "${titled}" — the brief below is where this work stands; it is also at ${handoff.briefPath}]\n${handoff.brief}\n[END HANDOFF]` }]
    : source.messages.slice(0, sliceEnd);
  const projectId = handoff ? (await codeFolderProject(handoff.folder, ctx.projectStore)).id : source.projectId;
  const compactionCheckpoint = handoff ? undefined : checkpointStillCovering(source.messages.slice(0, sliceEnd), source.compactionCheckpoint);
  const forkSession = {
    id: forkId, title: `${mode === "code" ? "Code" : "Fork"}: ${source.title}`,
    messages: JSON.parse(JSON.stringify(forkedMessages)),
    createdAt: Date.now(), updatedAt: Date.now(),
    forkedFrom: sourceId,
    forkAtIndex: atIndex,
    ...(mode === "code" ? { mode } : {}),
    ...(projectId ? { projectId } : {}),
    ...(compactionCheckpoint ? { compactionCheckpoint: { ...compactionCheckpoint } } : {}),
  };
  // A handoff's first message is the page's own (public/js/chat.js startFromHandoff).
  chatGoesOnFrom(sourceId, forkId, { messages: forkSession.messages, appSpeaksFirst: !!handoff });
  if (handoff && briefMayHoldRead) recordTextOfRunningRead(forkId, handoff.briefPath, handoff.brief);
  ctx.saveSession(forkSession);
  json(200, { ok: true, forkId, title: forkSession.title, messageCount: forkedMessages.length, mode: mode ?? "chat", projectId: projectId ?? null, ...(offered && handoff ? { handoffBrief: offered.brief } : {}) });
}
