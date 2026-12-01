// Routes for personal-agent job triggers (agents/job-triggers.ts):
//
// - POST /api/hooks/<hook id>: a webhook trigger called. The id is the
//   unguessable part of the hook's address; what was sent (up to 64 KB) starts
//   the job, as outside content. It reaches LAX from the internet only through
//   the hooks relay, which forwards exactly this route and nothing else
//   (broker-transport/device-paths.ts). An agent's own role is refused: an
//   agent calling its own webhook would be starting itself.
// - GET /api/personal-agents/<id>/triggers: what each of the agent's triggers
//   has seen and why one is not looking, for its settings.

import type { RouteHandler } from "../../server-context.js";
import { jsonResponse } from "../../server-utils.js";
import { triggerStatus, webhookCalled } from "../../agents/job-triggers.js";
import { publicHookBase } from "../../broker-transport/hook-bridge.js";

const HOOK = /^\/api\/hooks\/(hook-[a-f0-9]{32})$/;
const STATUS = /^\/api\/personal-agents\/([^/]+)\/triggers$/;
export const HOOK_BODY_MAX = 64 * 1024;

async function readCapped(req: AsyncIterable<unknown>): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buf.length;
    if (size > HOOK_BODY_MAX) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

export const handleJobTriggerRoutes: RouteHandler = async (method, url, req, res, _ctx, role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  const status = STATUS.exec(url.pathname);
  if (status && method === "GET") {
    json(200, { triggers: triggerStatus(decodeURIComponent(status[1])), hookBase: publicHookBase() });
    return true;
  }
  const hook = HOOK.exec(url.pathname);
  if (!hook) return false;
  if (method !== "POST") { json(405, { error: "A webhook is called with POST" }); return true; }
  if (role === "agent") { json(403, { error: "An agent cannot call a webhook" }); return true; }
  const body = await readCapped(req);
  if (body === null) { json(413, { error: `A webhook's body is ${HOOK_BODY_MAX / 1024} KB at most` }); return true; }
  const contentType = String(req.headers["content-type"] ?? "").slice(0, 100);
  // The same answer whether or not the address exists would hide nothing a
  // caller with a wrong address could use; a clear 404 helps the user who
  // pasted it wrong.
  if (!webhookCalled(hook[1], body, contentType)) { json(404, { error: "No job has this webhook, or its job is paused" }); return true; }
  json(202, { ok: true });
  return true;
};
