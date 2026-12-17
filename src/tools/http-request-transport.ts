// How http_request meets the wire: the headers a request starts with, and the
// refusal for a redirect a bound secret may not follow. The fetch itself is the
// shared hardened transport (web-egress.ts canonicalFetch).
import { isCredentialHeader, BROWSER_USER_AGENT, reachesOwnServer, selfCallAuthHeader } from "./web-egress.js";
import { declaredHeadersFor } from "../integrations/declared-headers.js";
import { commandedTurn, type WorkRef } from "../autonomy/agent-in-command.js";
import { declaredHeadersFor } from "../integrations/declared-headers.js";

export interface StartingHeaders {
  /** The headers sent before the model's own are added (with secrets resolved). */
  headers: Record<string, string>;
  /** The model's headers, unresolved, minus any dropped ones. */
  modelHeaders: Array<[string, string]>;
  /** A self call authenticates as the agent (null for any other host). */
  selfAuth: Record<string, string> | null;
  /** What the result says about headers that were dropped, and its meta. */
  droppedNote: string;
  droppedMeta: { dropped_headers?: string[] };
}

/** What every request to `url` starts with, before any credential: a browser
 *  user agent, then the headers a built-in integration's API requires there
 *  (integrations/declared-headers.ts), which may replace it. Settings' Test
 *  starts from the same set, so it checks the request the agent sends. */
export function outboundStartingHeaders(url: string): Record<string, string> {
  return { "User-Agent": BROWSER_USER_AGENT, ...declaredHeadersFor(url) };
}

/** The headers a request to `url` starts with: outboundStartingHeaders, and on
 *  a call to this server's own port the agent's credential in place of any the
 *  model wrote: the commanded-agent one when `from` is a chat turn the owner
 *  commands (autonomy/agent-in-command.ts commandedTurn, selfCallAuthHeader). */
export async function startingHeaders(url: string, given: unknown, from: Pick<WorkRef, "sessionId" | "callContext"> = {}): Promise<StartingHeaders> {
  const headers: Record<string, string> = outboundStartingHeaders(url);
  // Loopback self-calls authenticate with the least-privilege internal agent
  // token (null for any external host, so it never leaks off-box). The
  // cross-origin redirect stripping below removes `authorization` if a self
  // redirect ever crosses to another origin.
  const selfAuth = await selfCallAuthHeader(url, { commanded: commandedTurn(from) });
  if (selfAuth) Object.assign(headers, selfAuth);
  // A call to this server's own port runs as the agent: a credential header
  // the model wrote is dropped, because a known operator token would open
  // every route the agent role is denied (rbac-agent-denials.ts).
  const ownServer = await reachesOwnServer(url);
  const dropped: string[] = [];
  const modelHeaders: Array<[string, string]> = [];
  if (given && typeof given === "object") {
    for (const [key, value] of Object.entries(given as Record<string, unknown>)) {
      if (ownServer && isCredentialHeader(key)) {
        dropped.push(key);
        continue;
      }
      modelHeaders.push([String(key), String(value)]);
    }
  }
  const droppedNote = dropped.length === 0 ? "" :
    `\n\n[Dropped the ${dropped.join(", ")} header${dropped.length === 1 ? "" : "s"} you supplied: a request to ` +
    `Local Agent X's own server always runs as the agent, with the agent's own credential. If the server ` +
    `refuses the agent, its answer says where the user makes that change.]`;
  return { headers, modelHeaders, selfAuth, droppedNote, droppedMeta: dropped.length === 0 ? {} : { dropped_headers: dropped } };
}

/** A redirect to an origin where a bound secret is not approved: the hop is
 *  never sent, so neither the body nor a credential header reaches it. */
export class SecretRedirectStopped extends Error {
  constructor(readonly location: string, readonly names: string[]) {
    super(`Redirected to ${new URL(location).origin}, where ${names.map((n) => `{{${n}}}`).join(", ")} is not approved. The request was not followed there and nothing was re-sent.`);
  }
}
