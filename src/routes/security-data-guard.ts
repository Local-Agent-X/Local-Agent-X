import type { RouteHandler } from "../server-context.js";
import { jsonResponse, safeParseBody } from "../server-utils.js";
import { dataEgressGuardStatus, setDataEgressGuard } from "../security/index.js";

/** Settings → Security → Account numbers: whether the user is asked before a
 *  bank account, card or Social Security number leaves (data-egress-guard.ts). */
export const handleSecurityDataGuardRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  if (url.pathname !== "/api/security/data-guard" || (method !== "GET" && method !== "POST")) return false;
  const json = (status: number, data: unknown) => { jsonResponse(res, status, data, req); return true; };
  if (method === "GET") return json(200, dataEgressGuardStatus());
  if (role !== "operator" && role !== "user") return json(403, { error: "Changing the account-number guard requires operator or user role" });
  const body = await safeParseBody(req);
  if (typeof body?.enabled !== "boolean") return json(400, { error: "enabled must be true or false" });
  const status = setDataEgressGuard(body.enabled);
  ctx.broadcastAll({ type: "settings_changed", settings: { dataEgressGuard: status } });
  return json(200, { ok: true, ...status });
};
