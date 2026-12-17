/**
 * The headers a built-in integration's API requires on every request, applied
 * to any request to its base URL whoever sends it: the agent's http_request and
 * Settings' Test start from the same set (tools/http-request-transport.ts
 * outboundStartingHeaders), so Test measures the request the agent makes.
 *
 * Before this, the headers were only listed to the model as "Extra headers"
 * and Test sent its own. Discord refuses a browser User-Agent on sending,
 * channel and reaction routes with a 403 "internal network error" (code
 * 40333), while Test, sent without one, read connected (2026-12-16).
 *
 * Built-ins only: a custom integration's headers are authored over the
 * network, and applying them to every request to a host would let one change
 * what other calls send. A built-in whose base URL holds a per-install
 * {{site}} is skipped: its address is not known here, and none of its headers
 * are required.
 */
import { BUILTIN_INTEGRATIONS } from "./builtins/index.js";
import { otherHeaders } from "./auth.js";

/** The declared headers for a request to `url`, minus the credential header. */
export function declaredHeadersFor(url: string): Record<string, string> {
  for (const integration of BUILTIN_INTEGRATIONS) {
    const base = integration.baseUrl;
    if (!base || base.includes("{")) continue;
    if (url !== base && !url.startsWith(base.endsWith("/") ? base : `${base}/`) && !url.startsWith(`${base}?`)) continue;
    return otherHeaders({ ...integration, secretName: integration.credentials[0]?.name ?? "" });
  }
  return {};
}
