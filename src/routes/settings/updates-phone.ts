import type { RouteHandler } from "../../server-context.js";
import { jsonResponse, readBody } from "../../server-utils.js";
import { cameThroughPhoneTunnel } from "../../broker-transport/phone-tunnel-marker.js";
import {
  cancelRestartFromPhone, phoneUpdateStatus, restartNowFromPhone, startUpdateFromPhone,
} from "../../update-from-phone.js";

const RESTART_NOW = "/api/updates/phone/restart-now";

/** Each press, and why it was refused if it was. */
const PRESSES: Record<string, (shown: string) => { error: string } | null> = {
  "/api/updates/phone/start": () => refusal(startUpdateFromPhone()),
  [RESTART_NOW]: restartNowFromPhone,
  "/api/updates/phone/cancel-restart": () => refusal(cancelRestartFromPhone()),
};

const refusal = (error: string | null): { error: string } | null => (error === null ? null : { error });

/** What a press carries: nothing, or with "Restart now" the stamp of the work the
 *  phone showed, as the status gave it. Null for anything else. */
function stampIn(sent: string, isRestartNow: boolean): string | null {
  if (sent === "" || sent === "{}") return "";
  if (!isRestartNow) return null;
  let body: unknown;
  try { body = JSON.parse(sent); } catch { return null; }
  if (typeof body !== "object" || body === null || Object.keys(body).join() !== "over") return null;
  const { over } = body as { over: unknown };
  return typeof over === "string" && /^[0-9a-f,]*$/.test(over) ? over : null;
}

/**
 * The Desktop page of the paired phone's settings: where this app's update stands, and the
 * buttons to update it (update-from-phone.ts). For the phone alone: the desktop's
 * page has /api/updates and its own bridge, and the agent is refused these
 * (rbac-agent-denials.ts) since its apply_update asks the owner first. The
 * phone's mark alone proves nothing, any caller can set it, so the operator's
 * token the tunnel carries is asked for too. A press that carries more than
 * stampIn takes is refused rather than half obeyed.
 */
export const handlePhoneUpdateRoutes: RouteHandler = async (method, url, req, res, _ctx, role) => {
  if (url.pathname !== "/api/updates/phone" && !url.pathname.startsWith("/api/updates/phone/")) return false;
  const json = (status: number, data: unknown): true => { jsonResponse(res, status, data, req); return true; };
  if (role !== "operator" || !cameThroughPhoneTunnel(req)) return json(403, { error: "This is for the paired phone." });

  if (method === "GET" && url.pathname === "/api/updates/phone") return json(200, await phoneUpdateStatus());

  const press = method === "POST" && Object.hasOwn(PRESSES, url.pathname) ? PRESSES[url.pathname] : undefined;
  if (!press) return false;
  const shown = stampIn((await readBody(req)).trim(), url.pathname === RESTART_NOW);
  if (shown === null || url.search !== "") return json(400, { error: "An update takes no settings from the phone." });
  const refused = press(shown);
  return refused ? json(409, refused) : json(200, { ok: true });
};
