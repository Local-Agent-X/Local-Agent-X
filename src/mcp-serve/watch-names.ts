// What a run is called in the watch feed. The app that reads it is outside
// Agent X's protections, so a name is never what someone wrote to the agent:
// an op's `task` is a chat turn's whole message, or the owner's mail. It is a
// title a person or the app gave (a chat's, a worker's), or fixed words for
// what kind of run it is. One line, masked, at most WATCH_NAME_MAX characters.
//
// A chat is titled with the first words of its first message until a model
// names it (session/chat-title.ts), so such a title is the owner's own words
// and reads as "Chat". So does one this machine cannot tell apart from them,
// and a private chat's (session/private-session.ts), whose agents are not
// named either.
import { formatAgentDisplayName } from "../agency/agent-display-name.js";
import { Handler } from "../agency/handler.js";
import type { FieldAgentStatus } from "../agency/handler-types.js";
import { holdsCallerWrittenText } from "../memory/synthetic-sessions.js";
import { LINEAGE_UNREADABLE, rootStarterOf } from "../ops/op-starter.js";
import { readOp } from "../ops/op-store.js";
import { OP_TYPE, type HarnessOpType } from "../ops/op-types.js";
import { redactKnownSecrets } from "../sanitize.js";
import { redactCredentials } from "../security/secrets/credentials.js";
import type { ServerContext } from "../server-context.js";
import { hasNameOfItsOwn } from "../session/chat-title.js";
import type { Session } from "../types.js";
import { isPrivateSession } from "../session/private-session.js";

export const WATCH_NAME_MAX = 80;

/** Work another caller, or a contact on a bridge, asked for: never their words. */
export const CALLERS_RUN = "A caller's request";
export const UNNAMED_CHAT = "Chat";
export const UNNAMED_AGENT = "An agent";
/** An op whose type is a label a model gave it, or none this list knows. */
export const UNNAMED_WORK = "Background work";

/** The runs named by what they are; every harness type but the ones with a title. */
const WORK_NAMES: Record<Exclude<HarnessOpType, "chat_turn" | "voice_turn" | "agent_spawn">, string> = {
  [OP_TYPE.appBuild]: "Building an app",
  [OP_TYPE.appBuilder]: "Building an app",
  [OP_TYPE.scheduledMission]: "Running a scheduled job",
  [OP_TYPE.memoryConsolidation]: "Tidying its memory",
  [OP_TYPE.skillReview]: "Reviewing a skill",
  [OP_TYPE.failureReview]: "Reviewing a failing tool",
  [OP_TYPE.mailWatch]: "Checking mail",
  [OP_TYPE.travelWatch]: "Watching travel",
  [OP_TYPE.selfEdit]: "Repairing itself",
  [OP_TYPE.orchestrator]: "Running a build",
  [OP_TYPE.autopilotRound]: "Running an autopilot round",
  [OP_TYPE.freeform]: "Working on a chat's request",
  [OP_TYPE.delegationAck]: "Answering a chat",
  [OP_TYPE.reviewPublish]: "Reviewing a publish",
  [OP_TYPE.verifyDeliverable]: "Checking finished work",
  [OP_TYPE.correctDeliverable]: "Correcting finished work",
};

/** The run to name, by its ids and the op's type. */
export interface NamedRun {
  opId: string;
  type: string;
  sessionId?: string;
  agentId?: string;
}

const mask = (text: string): string => redactCredentials(redactKnownSecrets(text));

/** `text` as a name leaves this machine: masked, one line, capped, or null when nothing is left. */
export function watchName(text: string): string | null {
  // Masked again as one line: a break inside a secret hides it from the first pass.
  const line = mask(mask(text).replace(/[\p{C}\p{Zl}\p{Zp}\s]+/gu, " ").trim());
  if (line.length <= WATCH_NAME_MAX) return line || null;
  return `${line.slice(0, WATCH_NAME_MAX - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…`;
}

/** The chats a run may be named by: their titles, listed once however many runs ask, and one chat's transcript. */
export interface NamedChats {
  titleOf(sessionId: string): string | undefined;
  load(sessionId: string): Session | null;
}

export function chatsOf(ctx: Pick<ServerContext, "sessionStore">): NamedChats {
  let titles: Map<string, string> | undefined;
  return {
    titleOf: (id) => (titles ??= new Map(ctx.sessionStore.list().map((s) => [s.id, s.title]))).get(id),
    load: (id) => ctx.sessionStore.load(id),
  };
}

/** Titles already judged, by session: reading a chat's transcript to judge one is not done on every poll. */
const judged = new Map<string, { title: string; own: boolean }>();
const JUDGED_MAX = 500;

function chatName(chats: NamedChats, { opId, sessionId }: NamedRun): string {
  const title = sessionId ? chats.titleOf(sessionId) : undefined;
  if (!sessionId || !title) return UNNAMED_CHAT;
  let known = judged.get(sessionId);
  if (known?.title !== title) {
    const session = chats.load(sessionId);
    if (!session) return UNNAMED_CHAT;
    known = { title, own: hasNameOfItsOwn({ ...session, title }, readOp(opId)?.task) };
    // A chat whose first message is not saved yet is judged again at the next look.
    if (session.messages.length > 0) judged.set(sessionId, known);
    if (judged.size > JUDGED_MAX) judged.delete(judged.keys().next().value as string);
  }
  return (known.own && watchName(title)) || UNNAMED_CHAT;
}

/** The agent `agentId` as this process runs it, or null (it was started before a restart). */
export function agentStatusOf(agentId: string): FieldAgentStatus | null {
  try {
    return Handler.getInstance().getAgentStatus(agentId) as FieldAgentStatus;
  } catch {
    return null; // getAgentStatus throws for an agent it does not know
  }
}

/** The name and role the agent was started with. One started with no name of
 *  its own is held as "<Role>: <its task>" (agency/agent-display-name.ts):
 *  only the role is given then. */
function agentName(agentId: string | undefined): string {
  const agent = agentId ? agentStatusOf(agentId) : null;
  if (!agent) return UNNAMED_AGENT;
  const role = formatAgentDisplayName({ role: agent.role });
  const fromTask = agent.name.startsWith(`${role}: `) || agent.name.startsWith("Agent: ");
  const name = fromTask || agent.name === "Agent" ? "" : agent.name;
  if (!name) return role === "Agent" ? UNNAMED_AGENT : watchName(role) ?? UNNAMED_AGENT;
  const withRole = role === "Agent" || name.toLowerCase().includes(role.toLowerCase()) ? name : `${name} (${role})`;
  return watchName(withRole.length <= WATCH_NAME_MAX ? withRole : name) ?? UNNAMED_AGENT;
}

/** What `run` is called in the feed now. */
export function runName(chats: NamedChats, run: NamedRun): string {
  const starter = rootStarterOf(run.opId);
  const kind = WORK_NAMES[run.type as keyof typeof WORK_NAMES] ?? UNNAMED_WORK;
  // Whose work it is cannot be told: no title of it is given either.
  if (starter === LINEAGE_UNREADABLE) return kind;
  if (starter || (run.sessionId && holdsCallerWrittenText(run.sessionId))) return CALLERS_RUN;
  const untitled = isPrivateSession(run.sessionId);
  if (run.type === OP_TYPE.chatTurn || run.type === OP_TYPE.voiceTurn) return untitled ? UNNAMED_CHAT : chatName(chats, run);
  if (run.type === OP_TYPE.agentSpawn) return untitled ? UNNAMED_AGENT : agentName(run.agentId);
  return kind;
}
