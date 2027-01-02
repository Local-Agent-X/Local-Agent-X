/**
 * A chat's permission setting (autonomy/chat-profile.ts), as the chat's picker
 * on the desktop and on the paired phone reads and sets it.
 *
 *   GET  /api/autonomy/chat-profile?session=<id>
 *   POST /api/autonomy/chat-profile  {sessionId, profile}   its own; null follows the app's
 *                                    {sessionId, plan: true}  plan mode on
 *                                    {sessionId, startOver: true}  every chat's, when they can't be read
 *        Picking a profile ends plan mode, as the Plan chip does; `note` says so first.
 *
 * Both answer with the chat's state (ChatProfileView). A change that leaves the
 * chat under one of the loosest settings, and looser than it was, is refused
 * with 409 `{confirm: {title, words, yes, token}}`: what to ask the user. Sent again
 * with `confirmed: token` it is made. The token stands for that question alone: what
 * the chat is under (beneath plan mode too), what it is to be set to, what that
 * leads to and the words. It is good once, for a few minutes, while this server
 * runs. Where it is not, or any of those is another by then, the answer is 409
 * again, with the question as it is now.
 *
 * Only the operator: the desktop's own pages, and the paired phone over its
 * tunnel (broker-transport/device-paths.ts). rbac-agent-denials.ts keeps the
 * agent out of every /api/autonomy path, in command or not.
 */
import { randomBytes } from "node:crypto";
import type { RouteHandler } from "../../server-context.js";
import { jsonResponse, readBody } from "../../server-utils.js";
import { askingTexts, CHOICES_UNREADABLE, looserChatText, startOverText } from "../../autonomy/asking-rules-text.js";
import { appProfile, chatChoiceOf, chatProfile, choicesUnreadable, mayChoose, resetChatChoices, setChatChoice, unreadableChoicesMark } from "../../autonomy/chat-profile.js";
import { AGENT_IN_COMMAND, loadProfileName } from "../../autonomy/profile-store.js";
import { compareProfiles, getProfile, isProfileName, looserAnywhere, PROFILE_NAMES, type ProfileName, type ProfileStanding } from "../../autonomy/profiles.js";
import { isEnforcedPlanMode } from "../../canonical-loop/public/plan-ledger.js";
import { userSetPlanMode } from "../../chat-ws/plan-mode.js";

const PATH = "/api/autonomy/chat-profile";
const PLAN = "Plan";
const PLAN_SUMMARY = "researches and proposes, but can't change files until you pick another";
const PLAN_ENDS = "Plan mode is on. Picking a setting ends it, and the agent can change files again as that setting allows.";
/** What is asked about before a chat is set to it. */
const LOOSEST: ReadonlySet<string> = new Set(["Power", "Autonomous", AGENT_IN_COMMAND]);

export interface ChatProfileView {
  sessionId: string;
  /** False for a chat with no setting of its own (a personal agent's, a messaging channel's): no picker. */
  applies: boolean;
  /** The chat's own; null when it follows the app's. */
  choice: ProfileName | null;
  /** What its turns run under, by name. */
  effective: string;
  /** The app's setting, by name. */
  app: string;
  /** How `effective` stands to `app`; "different" where neither is the stricter. */
  compared: ProfileStanding;
  plan: boolean;
  /** What to tell the user before they pick. */
  note: string | null;
  /** The chats' settings can't be read: nothing but starting them over can be picked. */
  unreadable: boolean;
  /** `summary`: the main of what it asks about. `status`: the rest, what is not asked about included; none for plan mode. */
  options: Array<{ id: string; summary: string; status?: string }>;
}

interface Question { title: string; words: string; yes: string; about: string }

/** `about`: all that the yes is to, beside the words. */
function question(title: string, yes: string, words: string, about: readonly unknown[]): Question {
  return { title, words, yes, about: JSON.stringify([title, words, ...about]) };
}

/** Long enough to read the question. */
const YES_GOOD_FOR_MS = 5 * 60_000;
/** What each token handed out is a yes to. Gone with the process. */
const asked = new Map<string, { about: string; until: number }>();

/** The question as it is sent, with a token of its own. */
function put({ title, words, yes, about }: Question): { title: string; words: string; yes: string; token: string } {
  for (const [token, { until }] of asked) if (until <= Date.now()) asked.delete(token);
  const token = randomBytes(24).toString("hex");
  asked.set(token, { about, until: Date.now() + YES_GOOD_FOR_MS });
  return { title, words, yes, token };
}

/** Is `token` the yes to this question? It is spent by being shown, whatever the answer. */
function saidYes(token: unknown, { about }: Question): boolean {
  if (typeof token !== "string") return false;
  const given = asked.get(token);
  asked.delete(token);
  return given !== undefined && given.until > Date.now() && given.about === about;
}

/** What the user is asked before the chat's own setting is `choice`; undefined when nothing. */
function questionFor(sessionId: string, choice: ProfileName | null): Question | undefined {
  const plan = isEnforcedPlanMode(sessionId);
  const from = chatProfile(sessionId);
  const to = choice ? getProfile(choice) : appProfile();
  if (!LOOSEST.has(to.name) || !(plan || looserAnywhere(to, from))) return undefined;
  const name = choice ?? `your settings (${to.name})`;
  return question(`Use ${name} in this chat?`, `Use ${to.name}`, looserChatText(from, to, plan), [sessionId, choice, plan, from.name, to.name]);
}

function startOverQuestion(): Question {
  const { name } = appProfile();
  return question("Start the permissions of every chat over?", "Start over", startOverText(name), ["start over", name, unreadableChoicesMark()]);
}

export function chatProfileView(sessionId: string): ChatProfileView {
  const app = appProfile(), effective = chatProfile(sessionId);
  const texts = askingTexts().profiles;
  const plan = isEnforcedPlanMode(sessionId), unreadable = choicesUnreadable();
  return {
    sessionId,
    applies: mayChoose(sessionId),
    choice: chatChoiceOf(sessionId) ?? null,
    effective: effective.name,
    app: app.name,
    compared: compareProfiles(effective, app),
    plan,
    note: [...(unreadable ? [CHOICES_UNREADABLE] : []), ...(plan ? [PLAN_ENDS] : [])].join(" ") || null,
    unreadable,
    options: [
      { id: PLAN, summary: PLAN_SUMMARY },
      ...PROFILE_NAMES.map((name) => ({ id: name, summary: texts[name].summary, status: texts[name].status })),
    ],
  };
}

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
  let body: { sessionId?: unknown; profile?: unknown; plan?: unknown; startOver?: unknown; confirmed?: unknown } | null;
  try { body = JSON.parse(await readBody(req)); } catch { body = null; }
  const sessionId = body?.sessionId;
  if (!body || typeof sessionId !== "string") { json(400, { error: "sessionId required" }); return true; }
  if (!mayChoose(sessionId)) { json(409, { error: "This chat has no permission setting of its own." }); return true; }
  const needsYes = (now: Question | undefined): boolean => {
    if (!now || saidYes(body.confirmed, now)) return false;
    json(409, { error: "This needs your confirmation first.", confirm: put(now) });
    return true;
  };
  if (body.startOver === true) {
    if (!choicesUnreadable()) { json(409, { error: "Your chats' permission settings can be read again." }); return true; }
    if (needsYes(startOverQuestion())) return true;
    try { resetChatChoices(); } catch (e) { json(500, { error: (e as Error).message }); return true; }
    // Every chat's is another now, which is what this tells every window to ask for.
    ctx.broadcastAll({ type: "settings_changed", settings: { autonomyProfile: loadProfileName() } });
    json(200, chatProfileView(sessionId));
    return true;
  }
  if (body.plan === true) {
    userSetPlanMode(sessionId, true);
  } else {
    const { profile } = body;
    if (profile !== null && !isProfileName(profile)) { json(400, { error: `profile must be null or one of: ${PROFILE_NAMES.join(", ")}` }); return true; }
    if (choicesUnreadable()) { json(409, { error: CHOICES_UNREADABLE }); return true; }
    if (needsYes(questionFor(sessionId, profile))) return true;
    setChatChoice(sessionId, profile);
    if (isEnforcedPlanMode(sessionId)) userSetPlanMode(sessionId, false);
  }
  ctx.broadcastAll({ type: "settings_changed", settings: { chatProfile: { sessionId } } });
  json(200, chatProfileView(sessionId));
  return true;
};
