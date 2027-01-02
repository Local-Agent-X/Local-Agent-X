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
// allows under the File Access setting, less the app's own data folder (owner's
// call, 2026-12-26), never a credential file, and only a document, picture, media
// file or zip (server/local-files.ts decides each one).
// /api/workspace/browse lists a workspace folder for the phone's file explorer;
// it lists no credential file and follows no link out (routes/workspace-files.ts).
// /api/code-folders lists the code-session folders and adds one (routes/agents/
// projects.ts), so a code session started on the phone works in a folder: it
// exposes a folder's id, name and path, and no other project field or route.
// /api/code-folders/browse under it lists folders to pick one from, names and
// paths only, never a file (routes/agents/code-folder-browse.ts), by the owner's
// call (2026-12-26): the workspace, or, when the user chose "Whole computer" in
// Settings → Security, any folder the File Access setting lets the agent read.
// /api/code-folders/new makes one new, empty folder in a folder that listing shows
// and adds it (routes/agents/new-code-folder.ts): outside the workspace only where
// File Access allows a write, never over something already there. The choice itself
// is saved by POST /api/settings, which is not in this list, so a phone can't
// widen what it sees.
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
// /api/personal-agents is in by method as well as path, by the owner's call
// (2026-11-30): the phone lists the user's personal agents, opens one, runs a
// job now and changes anything in its settings, freedoms included (PATCH, each
// field held to the same rules as on the desktop, agents/personal.ts), except its
// helper scripts and the folders that start its jobs, which name a file or a place
// on this computer and are set there (2026-12-26, agents/phone-changes.ts). Making an
// agent (POST to the list) and deleting one (DELETE) stay on the desktop, so no
// method but those named below reaches these paths. It also reads an agent's
// activity, its approval record, its triggers' status, and the connector and
// capability catalogs its settings switch from; since 2026-12-01 it also reads
// and edits an agent's notes and signs the agent's own browser out of a site
// (never the user's shared sign-ins, which the route refuses), and reads, sets
// and removes an agent's picture; DELETE there removes only the picture. /api/inbox/draft and
// /api/inbox/edit read and change an agent's open draft before the user answers
// it (routes/inbox.ts), the bell's Edit; answering stays the phone's inbox frames.
// The broker phone is NOT an operator: nothing else on the operator API is in.

import { isSensitivePath } from "../data-lineage/index.js";
import { LOCAL_FILES_PREFIX } from "../server/local-files.js";

/** Endpoints the broker http-tunnel may proxy to loopback. */
export const DEVICE_HTTP_PREFIXES = ["/api/apps", "/apps/", "/api/sessions", "/api/providers", "/uploads/", "/videos/", "/images/", "/files/", LOCAL_FILES_PREFIX, "/api/workspace/browse", "/api/code-folders", "/api/voices/setup/call-system", "/api/collab", "/api/sync/device", "/api/connectors/", "/api/human-check/"];

/** Endpoints allowed as exactly this path, where a prefix would let in the writes beside them. */
export const DEVICE_HTTP_EXACT = ["/api/skins", "/api/skins/picture", "/api/skins/effect"];

/** Endpoints allowed only for the methods named: the path alone would let in a
 *  write beside a read (a DELETE beside a PATCH). One path segment never holds
 *  a slash, so an id can't stand in for a longer route. */
export const DEVICE_HTTP_ROUTES: ReadonlyArray<{ path: RegExp; methods: readonly string[] }> = [
  // The list; POST here makes an agent, which stays on the desktop.
  { path: /^\/api\/personal-agents$/, methods: ["GET"] },
  // One agent, or the connectors / capabilities catalog; DELETE stays on the desktop.
  { path: /^\/api\/personal-agents\/[^/]+$/, methods: ["GET", "PATCH"] },
  { path: /^\/api\/personal-agents\/[^/]+\/activity(?:\/[^/]+)?$/, methods: ["GET"] },
  { path: /^\/api\/personal-agents\/[^/]+\/approvals$/, methods: ["GET"] },
  { path: /^\/api\/personal-agents\/[^/]+\/triggers$/, methods: ["GET"] },
  { path: /^\/api\/personal-agents\/[^/]+\/jobs\/[^/]+\/run$/, methods: ["POST"] },
  // Its notes (a write passes the memory gate, memory/agent-notes.ts) and its
  // own browser: what it is signed in to, and signing it out of one site or all.
  { path: /^\/api\/personal-agents\/[^/]+\/notes$/, methods: ["GET", "PUT"] },
  // The notes left for it (agents/agent-inbox.ts): read them, leave one as the user, delete one.
  { path: /^\/api\/personal-agents\/[^/]+\/inbox$/, methods: ["GET", "POST"] },
  { path: /^\/api\/personal-agents\/[^/]+\/inbox\/[^/]+$/, methods: ["DELETE"] },
  { path: /^\/api\/personal-agents\/[^/]+\/browser$/, methods: ["GET"] },
  { path: /^\/api\/personal-agents\/[^/]+\/browser\/sign-out(?:-all)?$/, methods: ["POST"] },
  // Its picture (agents/personal-avatar.ts: only a real PNG, JPEG or WebP is kept).
  { path: /^\/api\/personal-agents\/[^/]+\/avatar$/, methods: ["GET", "PUT", "DELETE"] },
  // A big file the phone attaches, sent in pieces (server/upload-parts.ts). The phone
  // could already put a file in uploads by attaching it inline to a chat message;
  // this is the same file without holding it all in the phone's memory, stored and
  // type-checked the same way (server/upload-store.ts). Only these three POSTs.
  { path: /^\/api\/upload\/parts(?:\/[a-f0-9]{24}(?:\/done)?)?$/, methods: ["POST"] },
  { path: /^\/api\/inbox\/draft$/, methods: ["GET"] },
  { path: /^\/api\/inbox\/edit$/, methods: ["POST"] },
  // Retry and Edit on a chat's last turn (the phone's chat/lastTurn.ts): take the
  // last question and its reply back, as the desktop's chat does. The phone can
  // already delete or erase a whole chat (/api/sessions); this is less than that.
  { path: /^\/api\/retract$/, methods: ["POST"] },
  // Compact a chat by hand (routes/chat/compact-route.ts), by the owner's call
  // (2026-12-29): the phone shows how full a chat's context is (GET
  // /api/sessions/<id>/context) and presses the desktop's Compact. It names one
  // chat, which the phone can already read, delete or erase, and answers with
  // counts, never a word of the summary. A running turn refuses it, as on the
  // desktop. Exactly this path: /api/compact/continue, which starts another
  // chat, stays out.
  { path: /^\/api\/compact$/, methods: ["POST"] },
  // One step's whole output (routes/chat-tool-call.ts), for "Show all output" on a
  // chat the phone reopened, whose history keeps 500 characters a step. The phone
  // already gets every result whole as a turn runs; this is the same text later.
  // Only GET: POST /api/chat-tool-call/background stays on the desktop.
  { path: /^\/api\/chat-tool-call$/, methods: ["GET"] },
  // Every project's id, name and whether it is a code folder (routes/agents/
  // projects.ts), so the phone groups its chats by project. POST makes an
  // ordinary project from a name and reads nothing else sent. Changing or deleting
  // one, and all of /api/projects (folders, agents, secrets, tools), stays out.
  { path: /^\/api\/project-names$/, methods: ["GET", "POST"] },
  // One project's page (routes/agents/project-page.ts), by the owner's call
  // (2027-01-02): its name, the instructions the owner writes for its chats, the
  // files in its own folder and its memory. The phone saves the instructions, adds
  // files it has uploaded and moves one to the app's trash; the memory is read only.
  // No folder path, agent, secret or tool of the project is in it, a code folder
  // has no page, and /api/projects stays out.
  { path: /^\/api\/project-page\/proj-[A-Za-z0-9_-]+$/, methods: ["GET"] },
  { path: /^\/api\/project-page\/proj-[A-Za-z0-9_-]+\/instructions$/, methods: ["PUT"] },
  { path: /^\/api\/project-page\/proj-[A-Za-z0-9_-]+\/files$/, methods: ["POST"] },
  { path: /^\/api\/project-page\/proj-[A-Za-z0-9_-]+\/files\/[^/]+$/, methods: ["DELETE"] },
  // Update this app (update-from-phone.ts), by the owner's call (2027-01-01): where
  // the update stands, and three presses. One carries the stamp of the running work it
  // showed (updates-phone.ts), the others nothing. The phone can't name a
  // version, a source or a path, and the restart waits for running work as the
  // desktop's own does. The desktop's /api/updates routes stay out.
  { path: /^\/api\/updates\/phone$/, methods: ["GET"] },
  { path: /^\/api\/updates\/phone\/(?:start|restart-now|cancel-restart)$/, methods: ["POST"] },
  // The sidebar's order and pinned chats (session/sidebar-order.ts): the phone
  // shows its lists as the desktop does, moves a row, pins a chat. Ids only, both
  // ways. Exactly this path: /api/sidebar/pins, the desktop's pinned pages, stays out.
  { path: /^\/api\/sidebar\/order$/, methods: ["GET", "POST"] },
  // How much the agent may do without asking in one chat (routes/settings/chat-profile.ts),
  // by the owner's call. The app's own setting, /api/autonomy/profile, stays out.
  { path: /^\/api\/autonomy\/chat-profile$/, methods: ["GET", "POST"] },
  // What is scheduled on this computer, for the phone's Scheduled screen (routes/
  // bridges/cron/scheduled.ts): a list, one job with its runs, one run's report, run
  // it now, pause it. None says a job's prompt, keys, tools or files. All of
  // /api/cron, where jobs are made, changed and deleted, stays out.
  { path: /^\/api\/scheduled(?:\/[^/]+(?:\/runs\/[^/]+)?)?$/, methods: ["GET"] },
  { path: /^\/api\/scheduled\/[^/]+\/(?:run|paused)$/, methods: ["POST"] },
  // Which AI providers this desktop is connected to, a subscription sign-in for one
  // that is not, and signing out of one that is (routes/ai-connections.ts), by the
  // owner's calls (2027-01-01, 2027-01-02). The route starts none for a provider that
  // is connected, and answers with no token. API keys stay on the desktop, and so do
  // /api/auth, /api/secrets and /api/providers' writes.
  { path: /^\/api\/ai-connections$/, methods: ["GET"] },
  { path: /^\/api\/ai-connections\/[a-z-]+\/sign-in(?:\/(?:finish|cancel))?$/, methods: ["POST"] },
  { path: /^\/api\/ai-connections\/[a-z-]+\/disconnect$/, methods: ["POST"] },
];

/** The prefixes that name a file by its path, whose path is checked here too. */
const FILE_PATH_PREFIXES = ["/files/", LOCAL_FILES_PREFIX];

/** At a prefix or below it. A prefix ends on a whole segment: "/api/apps" is not "/api/apps-other". */
function isUnder(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`);
}

export function isDeviceAllowedPath(pathname: string): boolean {
  if (DEVICE_HTTP_EXACT.includes(pathname)) return true;
  if (!DEVICE_HTTP_PREFIXES.some((p) => isUnder(pathname, p))) return false;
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

/** Whether a path, as the server will route it, may be reached with this method:
 *  one the phone may reach with any method, or a route it may reach with the
 *  methods named. The path must already be resolved; deviceRequestTarget does it. */
export function isDeviceAllowedRequest(method: string, pathname: string): boolean {
  if (isDeviceAllowedPath(pathname)) return true;
  const verb = method.toUpperCase();
  return DEVICE_HTTP_ROUTES.some((route) => route.path.test(pathname) && route.methods.includes(verb));
}

/** The URL a phone's request goes to, or null when it may not go there. The check
 *  reads the very URL that is fetched: judged on the text the phone sent,
 *  "/api/apps/../settings" passed as an app path and was fetched as /api/settings
 *  with the operator token, since resolving a URL folds "..", "%2e%2e" and "\". */
export function deviceRequestTarget(origin: string, method: string, path: string): URL | null {
  if (!path.startsWith("/")) return null; // "@host/" would name another server
  let target: URL;
  try {
    target = new URL(`${origin}${path}`);
  } catch {
    return null;
  }
  if (target.origin !== new URL(origin).origin) return null;
  return isDeviceAllowedRequest(method, target.pathname) ? target : null;
}
