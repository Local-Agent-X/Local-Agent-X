// The two ways onto the approved list, as the serve listener answers them
// before the caller holds a token: another Agent X pairing over the home
// network (`/pair`, pairing.ts) and an app on this computer asking to connect
// (`/connect`, `/connect/claim`, app-requests.ts). Each is answered on its own
// listener only: `/pair` on the home network's, whose certificate pin the
// code covers, and `/connect` on this computer's, since an app on this
// computer reaches loopback alone. Any other pairing of path and listener is
// a 404, like every path the listener does not serve, and so is `/pair` with
// no window open: both before the body is read (enrollmentAnswering). The
// listener runs its usual checks first (source address, no Origin, Host,
// serving on there, and on the home network the flood guard, whatever the
// request carries) and counts a refused home network message (404, 403)
// against its source. On this computer's listener every app shares
// 127.0.0.1, so a refusal there is not counted: one app polling a lapsed
// request would otherwise lock every other app out of `/connect`, which the
// request caps bound already (app-requests.ts).
import { createLogger } from "../logger.js";
import type { ServeAccess, ServeNetwork, ServePeerKind } from "./config.js";
import { localAppRequests } from "./app-requests.js";
import { servePairing } from "./pairing.js";
import { issuePeerToken, PeerNameTaken } from "./peer-auth.js";

const logger = createLogger("mcp-serve");

const ENROLLMENT_PATHS = new Set(["/pair", "/connect", "/connect/claim"]);

/** The largest enrollment message read; each is a few hundred bytes. */
export const ENROLLMENT_BODY_CAP_BYTES = 4 * 1024;

/** Whether the listener hands `path` to answerEnrollment rather than to `/mcp`'s token check. */
export function isEnrollmentPath(path: string): boolean {
  return ENROLLMENT_PATHS.has(path);
}

/** An answer to one enrollment message (`/pair`, `/connect`, `/connect/claim`): an HTTP status and its JSON body. */
export interface EnrollmentAnswer { status: number; body: Record<string, unknown> }

/** Where the message arrived: which listener, the pin its certificate has (the home network's), and the data dir its peers are kept in. */
export interface EnrollmentAt { network: ServeNetwork; pin?: string; dataDir: string }

/** Tells every open Settings tab the pairing or the app requests changed; never throws. */
function notifySettings(): void {
  void import("../chat-ws/broadcast.js")
    .then(({ broadcastAll }) => broadcastAll({ type: "settings_changed", settings: { mcpServe: true } }))
    .catch((e) => logger.warn(`[mcp-serve] settings tabs not told: ${(e as Error).message}`));
}

/** Boot: a pairing window, an attempt or an app's request that runs out redraws every open Settings tab when it does. */
export function watchEnrollmentLapses(): void {
  servePairing().whenLapsed(notifySettings);
  localAppRequests().whenLapsed(notifySettings);
}

/** Whether an answer changed what Settings shows: anything but a claim still waiting, or a refusal. */
function changesView(answer: EnrollmentAnswer): boolean {
  return answer.status === 200 && answer.body.status !== "waiting";
}

/**
 * Whether `path` has anything to answer on this listener now, read before the
 * body is: a path of the other listener, or `/pair` with no window open and
 * no attempt under way, is a 404 unread.
 */
export function enrollmentAnswering(path: string, at: EnrollmentAt): boolean {
  if (path === "/pair") return at.network === "home-network" && !!at.pin && servePairing().answering();
  return at.network === "loopback" && (path === "/connect" || path === "/connect/claim");
}

/** The token for a caller the owner allowed under `name`, or null when an approved caller took the name since. */
function issueUnder(kind: ServePeerKind, name: string, dataDir: string, access?: ServeAccess): string | null {
  try {
    return issuePeerToken(kind, name, dataDir, access).token;
  } catch (e) {
    if (!(e instanceof PeerNameTaken)) throw e;
    logger.warn(`[mcp-serve] no key issued: ${e.message}; the caller hears it was declined`);
    return null;
  }
}

/** The answer to `body` posted at `path`, or null when this listener does not serve that path. */
export function answerEnrollment(path: string, body: unknown, at: EnrollmentAt): EnrollmentAnswer | null {
  if (!enrollmentAnswering(path, at)) return null;
  let answer: EnrollmentAnswer;
  if (path === "/pair") answer = servePairing().message(body, at.pin as string, (name) => issueUnder("machine", name, at.dataDir));
  else if (path === "/connect") answer = localAppRequests().request(body);
  else answer = localAppRequests().claim(body, (name, access) => issueUnder("local-app", name, at.dataDir, access));
  if (changesView(answer)) notifySettings();
  return answer;
}
