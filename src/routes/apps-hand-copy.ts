/**
 * The page the user is looking at, saved as a mockup they can edit by hand
 * (app-runtime/hand-copy.ts). Called from handleAppRoutes (apps.ts).
 *
 *   POST /api/apps/hand-copy → write the copy and say which app it is
 *
 * The shell sends what the page said of itself (public/js/page-copy.js): the
 * page is not trusted, so the copy is cleaned here and is refused if a script
 * or one of the preview's access tokens is still in it. Like a mockup's save,
 * this is the user's own press at this computer: the agent's credential and
 * the paired phone are refused. The app the copy was taken of is not touched.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { dirname } from "node:path";
import type { ServerContext } from "../server-context.js";
import { asHandCopy, handCopyAppId, handCopySourceOf, readHandCopySource, type HandCopySource } from "../app-runtime/hand-copy.js";
import { holdsScripts, MOCKUP_BYTES_MAX, mockupFileOf } from "../app-runtime/mockup-document.js";
import { cameThroughPhoneTunnel } from "../broker-transport/phone-tunnel-marker.js";
import { isEnforcedPlanMode } from "../canonical-loop/public/plan-ledger.js";
import { createLogger } from "../logger.js";
import { writeValidatedFile } from "../security/layer/index.js";
import { safeParseBody } from "../server-utils.js";
import { carriesToken } from "./apps-mockup.js";

const logger = createLogger("routes.apps-hand-copy");

type Json = (status: number, data: unknown) => void;

const TOO_BIG = `This page is over ${MOCKUP_BYTES_MAX / (1024 * 1024)} MB as one file, so it was not copied.`;

export async function handleAppHandCopyRoute(
  method: string, appPath: string, req: IncomingMessage, json: Json, ctx: ServerContext, role: string,
): Promise<boolean> {
  if (method !== "POST" || appPath !== "/api/apps/hand-copy") return false;
  if (role === "agent" || cameThroughPhoneTunnel(req)) {
    json(403, { error: "Only the user can copy a page to edit by hand, from this computer." });
    return true;
  }
  let body: Record<string, unknown> | null;
  try { body = await safeParseBody(req); }
  catch { json(413, { error: TOO_BIG }); return true; }
  const answer = writeHandCopy(body, ctx);
  json(answer.status, answer.data);
  return true;
}

const refuse = (status: number, error: string) => ({ status, data: { error } });

/** The workspace app whose page this was, when it is one: the app whose own
 *  capabilities the server put in that page. A page in the Browser pane may be
 *  an app of this install too, at /apps/<id>/. */
function servedAppOf(source: HandCopySource): string | null {
  if (source.kind === "app") return source.app;
  return /^\/apps\/([a-zA-Z0-9_-]{1,64})(?:\/|$)/.exec(new URL(source.url).pathname)?.[1] ?? null;
}

function writeHandCopy(body: Record<string, unknown> | null, ctx: ServerContext): { status: number; data: unknown } {
  if (!body || typeof body.html !== "string" || typeof body.sessionId !== "string" || !body.sessionId) return refuse(400, "html and sessionId required");
  if (isEnforcedPlanMode(body.sessionId)) return refuse(409, "This chat is in plan mode, which changes no files. Leave plan mode, then edit by hand.");
  const source = readHandCopySource(body.from);
  if (!source) return refuse(400, "Only an app, or a page this computer serves (http://localhost or http://127.0.0.1), can be edited by hand.");
  if (Buffer.byteLength(body.html) > MOCKUP_BYTES_MAX) return refuse(413, TOO_BIG);

  const app = handCopyAppId(source);
  const file = mockupFileOf(ctx.config.workspace, app);
  if (!file) return refuse(500, "The copy's folder resolves outside the workspace.");
  if (existsSync(file) && !handCopySourceOf(readFileSync(file, "utf-8"))) return refuse(409, `workspace/apps/${app} holds something that is not a copy, so nothing was written over it.`);

  const page = asHandCopy(body.html, source, body.title);
  if (!/<body\b/i.test(page)) return refuse(422, "The page did not send back a document, so nothing was copied. Reload it and try again.");
  if (holdsScripts(page) || carriesToken(page, ctx.config.authToken, servedAppOf(source) ?? app)) {
    return refuse(422, "The copy still holds a script or an access token of the preview, so it was not saved. Reload the page and try again.");
  }
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeValidatedFile(file, page);
  } catch (e) {
    logger.warn(`[hand-copy] write of ${app} failed: ${(e as Error).message}`);
    return refuse(500, `The copy could not be written: ${(e as Error).message}`);
  }
  ctx.broadcastAll({ type: "settings_changed", settings: { apps: true } });
  return { status: 200, data: { ok: true, app } };
}
