// /api/account/* — the thin HTTP surface the in-app account page (public/account.html)
// drives to set up the agentxos account: device-code login, then QR pairing. The real
// orchestration runs in the AccountManager (broker-transport/account); these routes
// just trigger its background flows and report status. Operator-token gated by the
// request handler (like every /api/* route), so only the local user can set this up.
//
// The flows are fire-and-forget triggers (202) whose progress the page reads by polling
// GET /api/account/status — the in-flight login prompt + pairing QR live in the manager.
// The runtime module is lazy-imported so the account/broker code stays off the boot graph.

import type { RouteHandler } from "../server-context.js";
import { jsonResponse } from "../server-utils.js";

export const handleAccountRoutes: RouteHandler = async (method, url, req, res) => {
  if (!url.pathname.startsWith("/api/account/")) return false;

  const { getAccountManager, stopBrokerPresence } = await import("../broker-transport/account/runtime.js");
  const manager = getAccountManager();

  if (method === "GET" && url.pathname === "/api/account/status") {
    jsonResponse(res, 200, manager.status(), req);
    return true;
  }
  if (method === "POST" && url.pathname === "/api/account/login/start") {
    void manager.startLogin(); // background; page polls status for the code
    jsonResponse(res, 202, { ok: true }, req);
    return true;
  }
  if (method === "POST" && url.pathname === "/api/account/pair/start") {
    // ?force=1 → re-pair: show a QR even while paired (a phone that never scanned this
    // desktop can re-link without a destructive Disconnect). Background; page polls status.
    void manager.startPairing({ force: url.searchParams.get("force") === "1" });
    jsonResponse(res, 202, { ok: true }, req);
    return true;
  }
  if (method === "POST" && url.pathname === "/api/account/pair/unpair") {
    const error = await manager.unpair(); // revoke the server-side pairing, then drop presence
    // Still paired: not known to be over, so the phone keeps what connection it has; or
    // done, and another phone paired meanwhile has its own.
    if (!manager.status().paired) stopBrokerPresence();
    jsonResponse(res, error === null ? 200 : 502, error === null ? { ok: true } : { ok: false, error }, req);
    return true;
  }
  if (method === "POST" && url.pathname === "/api/account/signout") {
    manager.signOut();
    stopBrokerPresence();
    jsonResponse(res, 200, { ok: true }, req);
    return true;
  }

  return false;
};
