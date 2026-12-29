/**
 * A mockup edited by hand in the preview (public/js/mockup-editor.js). Called
 * from handleAppRoutes (apps.ts).
 *
 *   GET  /api/apps/<id>/mockup → whether the app is a mockup, its page's
 *        version, and the sizes the preview can be switched to
 *   POST /api/apps/<id>/mockup → save the edited page and get back the message
 *        the shell sends the chat
 *
 * The save writes over the mockup's own index.html, so the path the agent knows
 * keeps naming the current design; the page as it was goes to the app's
 * snapshots first, and a save whose snapshot failed does not happen. The caller
 * is checked like every /api call (server/request-auth.ts, operator token);
 * beyond that the agent's own credential and the paired phone are refused here,
 * since the message that comes back speaks for the user at this screen.
 */
import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { resolve } from "node:path";
import type { ServerContext } from "../server-context.js";
import { handCopySourceOf, stampHandCopy } from "../app-runtime/hand-copy.js";
import { cleanMockup, holdsScripts, isMockupPage, MOCKUP_BYTES_MAX, mockupFileOf, mockupVersion } from "../app-runtime/mockup-document.js";
import { mockupEditsMessage, readMockupEdits, readMockupNotes, readMockupView } from "../app-runtime/mockup-edits.js";
import { cameThroughPhoneTunnel } from "../broker-transport/phone-tunnel-marker.js";
import { EMULATION_PRESETS } from "../browser/emulation.js";
import { isEnforcedPlanMode } from "../canonical-loop/public/plan-ledger.js";
import { writeValidatedFile } from "../security/layer/index.js";
import { deriveAppChatCapability, deriveAppDataCapability, deriveConnectorCapability } from "../server/app-connector-auth.js";
import { safeParseBody } from "../server-utils.js";
import { listAppSnapshots, snapshotAppTurn } from "../tools/app-tools/snapshots.js";
import { createLogger } from "../logger.js";

const logger = createLogger("routes.apps-mockup");

type Json = (status: number, data: unknown) => void;

/** The sizes the preview offers: the devices the agent's own browser emulates. */
const VIEWPORTS = { phone: EMULATION_PRESETS.iphone.viewport, tablet: EMULATION_PRESETS.ipad.viewport };

const MOCKUP_ROUTE = /^\/api\/apps\/([^/]+)\/mockup$/;

export async function handleAppMockupRoutes(
  method: string, appPath: string, req: IncomingMessage, json: Json, ctx: ServerContext, role: string,
): Promise<boolean> {
  const match = MOCKUP_ROUTE.exec(appPath);
  if (!match || (method !== "GET" && method !== "POST")) return false;
  const file = mockupFileOf(ctx.config.workspace, match[1]);
  if (!file) { json(400, { error: "Invalid app id" }); return true; }
  if (method === "GET") {
    const page = existsSync(file) ? readFileSync(file, "utf-8") : null;
    json(200, { exists: page !== null, mockup: page !== null && isMockupPage(page), version: page === null ? "" : mockupVersion(page), viewports: VIEWPORTS });
    return true;
  }
  if (role === "agent" || cameThroughPhoneTunnel(req)) {
    json(403, { error: "Only the user can save a mockup's edits, from the preview on this computer." });
    return true;
  }
  let body: Record<string, unknown> | null;
  try { body = await safeParseBody(req); }
  catch { json(413, { error: TOO_BIG }); return true; }
  const answer = saveMockup(match[1], file, body, ctx);
  json(answer.status, answer.data);
  return true;
}

const TOO_BIG = `The edited page is over ${MOCKUP_BYTES_MAX / (1024 * 1024)} MB, so it was not saved. Pictures in it may need to be smaller.`;

const refuse = (status: number, error: string, more: object = {}) => ({ status, data: { error, ...more } });

/** Every capability a served page is handed, none of which may reach the disk or the model. */
export function carriesToken(text: string, operatorToken: string, appId: string): boolean {
  return [operatorToken, deriveConnectorCapability(operatorToken), deriveAppChatCapability(operatorToken, appId), deriveAppDataCapability(operatorToken, appId)]
    .some((token) => token !== "" && text.includes(token));
}

/** Copy the page as it is now into the app's snapshots; whether it is there. */
function keepCurrentPage(workspaceDir: string, appId: string): boolean {
  const turnIdx = listAppSnapshots(appId)[0]?.turnIdx ?? 0;
  const kept = snapshotAppTurn(appId, workspaceDir, turnIdx, [resolve(workspaceDir, "apps", appId, "index.html")]);
  return kept !== null && kept.copied.length === 1;
}

function saveMockup(appId: string, file: string, body: Record<string, unknown> | null, ctx: ServerContext): { status: number; data: unknown } {
  if (!body || typeof body.html !== "string" || typeof body.sessionId !== "string" || !body.sessionId) return refuse(400, "html and sessionId required");
  if (isEnforcedPlanMode(body.sessionId)) {
    return refuse(409, "This chat is in plan mode, which changes no files. Leave plan mode, then save the mockup; your edits are still here.");
  }
  if (!existsSync(file)) return refuse(404, "This mockup is no longer there.");
  const current = readFileSync(file, "utf-8");
  if (!isMockupPage(current)) return refuse(409, "This page is not a mockup any more, so the edits were not saved over it.");
  if (body.overwrite !== true && body.version !== mockupVersion(current)) {
    return refuse(409, "The page changed on disk after you opened it.", { changed: true });
  }
  if (Buffer.byteLength(body.html) > MOCKUP_BYTES_MAX) return refuse(413, TOO_BIG);
  // A hand copy says what it is a copy of in the words the server wrote, not the page's.
  const copyOf = handCopySourceOf(current);
  const page = copyOf ? stampHandCopy(cleanMockup(body.html), copyOf) : cleanMockup(body.html);
  // Marked before, so a page that lost the mark is not the one that was opened.
  if (!isMockupPage(page) || !/<body\b/i.test(page)) return refuse(422, "The preview did not send back the mockup, so nothing was saved. Reload it and try again.");

  const edits = readMockupEdits(body.edits);
  const message = mockupEditsMessage({
    app: appId, path: `workspace/apps/${appId}/index.html`, view: readMockupView(body.view), edits, notes: readMockupNotes(body.notes), copyOf,
  });
  if (holdsScripts(page) || carriesToken(page + message, ctx.config.authToken, appId)) {
    return refuse(422, "The edited page still holds a script or an access token of the preview, so nothing was saved. Reload it and try again.");
  }
  if (!keepCurrentPage(ctx.config.workspace, appId)) return refuse(500, "The page as it was could not be kept as a snapshot, so nothing was saved.");
  try { writeValidatedFile(file, page); }
  catch (e) {
    logger.warn(`[mockup] save of ${appId} failed: ${(e as Error).message}`);
    return refuse(500, `The page could not be written: ${(e as Error).message}`);
  }
  ctx.broadcastAll({ type: "settings_changed", settings: { apps: true } });
  return { status: 200, data: { ok: true, message, version: mockupVersion(page) } };
}
