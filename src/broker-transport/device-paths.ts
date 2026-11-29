// The HTTP path allowlist for a remote (phone) principal reaching the desktop
// over the broker http-tunnel. This is the security boundary the broker phone
// is held to: it can read the app viewer/state and its OWN conversations (the
// phone shows the same chat history + list as the desktop — load history then
// subscribe for the live tail, like the web client). It also reads the media
// that conversation references: /uploads (photos it attached) plus /videos and
// /images (media the agent generated) — without these a generated video/image
// renders as a dead placeholder on the phone.
//
// /files (the workspace) is in since 2026-10-24, by the owner's call: a reply
// that links a workspace document left the phone with nothing to open, and the
// paired phone already reaches further than this (it drives the agent, which
// reads the workspace, and Live Screen drives the desktop). Credential files are
// still refused here, so a phone never pulls a key or .env out of the workspace.
// /local-files (a file outside the workspace a reply named: a photo in Pictures)
// is in since 2026-11-26, by the owner's call: the agent the phone drives already
// reads and moves those files. It reaches exactly what the agent's own read gate
// allows under the File Access setting, never a credential file, and only a
// document, picture, media file or zip (server/local-files.ts decides each one).
// /api/workspace/browse lists a workspace folder for the phone's file explorer;
// it lists no credential file and follows no link out (routes/workspace-files.ts).
// /api/code-folders lists the code-session folders and adds one (routes/agents/
// projects.ts), so a code session started on the phone works in a folder: it
// exposes a folder's id, name and path, and no other project field or route.
// /api/voices/setup/call-system reads and starts the voice system the user's
// saved voice needs (routes/bridges/voice-setup/call-system.ts), so a call from
// the phone works when the desktop restarted with its sidecars down. It starts
// only what is installed and already chosen, names no tier, and the rest of
// /api/voices/setup (install, repair, stop, any tier by name) stays out.
// /api/collab lists the collabs and starts or stops one (routes/agents/collab.ts),
// so a research collab can be started from the phone as from a desktop chat. It
// answers with each collab's question, members and step, never a report's text,
// and a member can only be a model the desktop is signed in to. The phone
// already starts chats and drives the agent; this starts several at once.
// /api/sync/device reads Agent Sync's state and presses its Sync now, Force pull
// and Force push (sync/device-sync.ts), by the owner's call (2026-11-13), so the
// user can sync this computer with its repo while away from it. Only the repo
// this desktop was already set up for: the rest of /api/sync (configure, which
// names the repo and token, and status, which shows the repo) stays out.
// /api/connectors/<name>/... is the connector proxy an app calls for a service
// (routes/connector-proxy.ts), in by the owner's call (2026-11-16): an app opened
// on the phone loaded but every button failed, since its calls go through it.
// Each call is still held to that connector's own allow list. The trailing slash
// keeps the bare /api/connectors listing (every connector and its folder) out.
// /api/human-check/<chat> shows the page of a chat whose browser hit an "I am
// human" check and relays the user's tap on it (routes/browser/human-check.ts),
// by the owner's call (2026-11-17): the agent never ticks the box, so the user
// does, from the phone the alert reached. It answers only while that chat's
// check is handed to the user; every other browser stays out.
// /api/skins, /api/skins/picture and /api/skins/effect (exact paths, not
// prefixes) read the theme library, a theme's picture made phone-sized and its
// own effect code (routes/skins.ts), by the owner's call (2026-11-29): the phone
// shows the desktop's themes, moving layer included (it runs the code in a
// sandboxed view with no network). All three answer GET only, so the phone reads
// themes and never saves, copies or removes one; every other /api/skins path
// stays out.
// The broker phone is NOT an operator: nothing else on the operator API is in.

import { isSensitivePath } from "../data-lineage/index.js";
import { LOCAL_FILES_PREFIX } from "../server/local-files.js";

/** Endpoints the broker http-tunnel may proxy to loopback. */
export const DEVICE_HTTP_PREFIXES = ["/api/apps", "/apps/", "/api/sessions", "/api/providers", "/uploads/", "/videos/", "/images/", "/files/", LOCAL_FILES_PREFIX, "/api/workspace/browse", "/api/code-folders", "/api/voices/setup/call-system", "/api/collab", "/api/sync/device", "/api/connectors/", "/api/human-check/"];

/** Endpoints allowed as exactly this path, where a prefix would let in the writes beside them. */
export const DEVICE_HTTP_EXACT = ["/api/skins", "/api/skins/picture", "/api/skins/effect"];

/** The prefixes that name a file by its path, whose path is checked here too. */
const FILE_PATH_PREFIXES = ["/files/", LOCAL_FILES_PREFIX];

export function isDeviceAllowedPath(pathname: string): boolean {
  if (DEVICE_HTTP_EXACT.includes(pathname)) return true;
  if (!DEVICE_HTTP_PREFIXES.some((p) => pathname === p || pathname.startsWith(p))) return false;
  const prefix = FILE_PATH_PREFIXES.find((p) => pathname.startsWith(p));
  if (prefix === undefined) return true;
  let rel: string;
  try {
    rel = decodeURIComponent(pathname.slice(prefix.length));
  } catch {
    return false; // malformed escape: not a path anyone can name
  }
  return rel !== "" && !isSensitivePath(rel);
}
