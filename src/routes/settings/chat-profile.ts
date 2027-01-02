/**
 * A chat's permission setting (autonomy/chat-profile.ts), as the chat's picker
 * on the desktop and on the paired phone reads and sets it.
 *
 *   GET  /api/autonomy/chat-profile?session=<id>
 *   POST /api/autonomy/chat-profile  {sessionId, profile}   its own; null follows the app's
 *                                    {sessionId, plan: true}  plan mode on
 *        Picking a profile ends plan mode, as the Plan chip does.
 *
 * Both answer with the chat's state (ChatProfileView). A change that leaves the
 * chat under one of the loosest settings, and looser than it was, is refused
 * with 409 `{confirm, from}`: the words to ask the user, and the setting they are
 * about. Sent again with `confirmedFrom: from` it is made, unless the chat has
 * another setting by then: that answers 409 again, with the words for that one.
 *
 * Only the operator: the desktop's own pages, and the paired phone over its
 * tunnel (broker-transport/device-paths.ts). rbac-agent-denials.ts keeps the
 * agent out of every /api/autonomy path, in command or not.
 */
import type { RouteHandler } from "../../server-context.js";
import { jsonResponse, readBody } from "../../server-utils.js";
import { askingTexts, looserChatText } from "../../autonomy/asking-rules-text.js";
import { appProfile, chatChoiceOf, chatProfile, mayChoose, setChatChoice } from "../../autonomy/chat-profile.js";
import { AGENT_IN_COMMAND } from "../../autonomy/profile-store.js";
import { compareProfiles, getProfile, isProfileName, PROFILE_NAMES, type Profile, type ProfileName } from "../../autonomy/profiles.js";
import { isEnforcedPlanMode } from "../../canonical-loop/public/plan-ledger.js";
import { userSetPlanMode } from "../../chat-ws/plan-mode.js";

const PATH = "/api/autonomy/chat-profile";
const PLAN = "Plan";
const PLAN_SUMMARY = "researches and proposes, but can't change files until you pick another";
/** What is asked about before a chat is set to it. */
const LOOSEST: ReadonlySet<string> = new Set(["Power", "Autonomous", AGENT_IN_COMMAND]);

export interface ChatProfileView {
  sessionId: string;
  /** False for a chat with no setting of its own (a personal agent's): no picker. */
  applies: boolean;
  /** The chat's own; null when it follows the app's. */
  choice: ProfileName | null;
  /** What its turns run under, by name. */
  effective: string;
  /** The app's setting, by name. */
  app: string;
  /** How `effective` stands to `app`. */
  compared: "looser" | "stricter" | "same";
  plan: boolean;
  options: Array<{ id: string; summary: string }>;
}

/** What the user is asked before the chat goes to `to`; undefined when nothing. */
function confirmFor(sessionId: string, to: Profile): string | undefined {
  const plan = isEnforcedPlanMode(sessionId);
  const from = chatProfile(sessionId);
  const looser = plan || compareProfiles(to, from) === "looser" || (to.name === AGENT_IN_COMMAND && from.name !== AGENT_IN_COMMAND);
  return looser && LOOSEST.has(to.name) ? looserChatText(from, to, plan) : undefined;
}

export function chatProfileView(sessionId: string): ChatProfileView {
  const app = appProfile(), effective = chatProfile(sessionId);
  const texts = askingTexts().profiles;
  return {
    sessionId,
    applies: mayChoose(sessionId),
    choice: chatChoiceOf(sessionId) ?? null,
    effective: effective.name,
    app: app.name,
    compared: compareProfiles(effective, app),
    plan: isEnforcedPlanMode(sessionId),
    options: [
      { id: PLAN, summary: PLAN_SUMMARY },
      ...PROFILE_NAMES.map((name) => ({ id: name, summary: texts[name].summary })),
    ],
  };
}

/** What the chat is under now, as `confirmedFrom` names it. */
const standing = (sessionId: string): string => (isEnforcedPlanMode(sessionId) ? PLAN : chatProfile(sessionId).name);

export const handleChatProfileRoute: RouteHandler = async (method, url, req, res, ctx, role) => {
  if (url.pathname !== PATH || (method !== "GET" && method !== "POST")) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  if (role !== "operator") { json(403, { error: "Only the owner can see or change a chat's permission setting." }); return true; }
  if (method === "GET") {
    const sessionId = url.searchParams.get("session") ?? "";
    if (!sessionId) { json(400, { error: "session required" }); return true; }
    json(200, chatProfileView(sessionId));
    return true;
  }
  let body: { sessionId?: unknown; profile?: unknown; plan?: unknown; confirmedFrom?: unknown } | null;
  try { body = JSON.parse(await readBody(req)); } catch { body = null; }
  const sessionId = body?.sessionId;
  if (!body || typeof sessionId !== "string") { json(400, { error: "sessionId required" }); return true; }
  if (!mayChoose(sessionId)) { json(409, { error: "This chat has no permission setting of its own." }); return true; }
  if (body.plan === true) {
    userSetPlanMode(sessionId, true);
  } else {
    const { profile } = body;
    if (profile !== null && !isProfileName(profile)) { json(400, { error: `profile must be null or one of: ${PROFILE_NAMES.join(", ")}` }); return true; }
    const confirm = confirmFor(sessionId, profile === null ? appProfile() : getProfile(profile));
    if (confirm && body.confirmedFrom !== standing(sessionId)) {
      json(409, { error: "This needs your confirmation first.", confirm, from: standing(sessionId) });
      return true;
    }
    setChatChoice(sessionId, profile);
    if (isEnforcedPlanMode(sessionId)) userSetPlanMode(sessionId, false);
  }
  ctx.broadcastAll({ type: "settings_changed", settings: { chatProfile: { sessionId } } });
  json(200, chatProfileView(sessionId));
  return true;
};
