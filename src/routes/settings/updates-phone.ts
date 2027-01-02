import type { RouteHandler } from "../../server-context.js";
import { jsonResponse, readBody } from "../../server-utils.js";
import { cameThroughPhoneTunnel } from "../../broker-transport/phone-tunnel-marker.js";
import {
  cancelRestartFromPhone, phoneUpdateStatus, restartNowFromPhone, startUpdateFromPhone,
} from "../../update-from-phone.js";

/** Each press, and why it was refused if it was. */
const PRESSES: Record<string, () => string | null> = {
  "/api/updates/phone/start": startUpdateFromPhone,
  "/api/updates/phone/restart-now": restartNowFromPhone,
  "/api/updates/phone/cancel-restart": cancelRestartFromPhone,
};

/**
 * The Desktop page of the paired phone's settings: where this app's update stands, and the
 * buttons to update it (update-from-phone.ts). For the phone alone: the desktop's
 * page has /api/updates and its own bridge, and the agent is refused these
 * (rbac-agent-denials.ts) since its apply_update asks the owner first. A press
 * carries nothing, and one that does is refused rather than half obeyed.
 */
export const handlePhoneUpdateRoutes: RouteHandler = async (method, url, req, res) => {
  if (url.pathname !== "/api/updates/phone" && !url.pathname.startsWith("/api/updates/phone/")) return false;
  const json = (status: number, data: unknown): true => { jsonResponse(res, status, data, req); return true; };
  if (!cameThroughPhoneTunnel(req)) return json(403, { error: "This is for the paired phone." });

  if (method === "GET" && url.pathname === "/api/updates/phone") return json(200, await phoneUpdateStatus());

  const press = method === "POST" && Object.hasOwn(PRESSES, url.pathname) ? PRESSES[url.pathname] : undefined;
  if (!press) return false;
  const sent = (await readBody(req)).trim();
  if ((sent !== "" && sent !== "{}") || url.search !== "") return json(400, { error: "An update takes no settings from the phone." });
  const refused = press();
  return refused ? json(409, { error: refused }) : json(200, { ok: true });
};
