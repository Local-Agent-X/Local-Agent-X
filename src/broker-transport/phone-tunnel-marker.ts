/**
 * The mark every request from the paired phone carries on this computer.
 *
 * The http tunnel (http-tunnel-bridge.ts) calls the loopback server with the
 * operator's token, so the token does not say who asked. This header does: the
 * bridge puts it on every request it sends on, after dropping whatever the phone
 * sent under that name. It is read by presence, never by value.
 *
 * It limits; it grants nothing. Any caller can set it on a request of its own, so
 * a route for the phone alone checks the operator's role as well
 * (routes/settings/updates-phone.ts).
 */
import type { IncomingMessage } from "node:http";

export const PHONE_TUNNEL_HEADER = "x-lax-tunnel";

/** Whether this request came from the paired phone, through the http tunnel. */
export function cameThroughPhoneTunnel(req: Pick<IncomingMessage, "headers">): boolean {
  return req.headers[PHONE_TUNNEL_HEADER] !== undefined;
}
