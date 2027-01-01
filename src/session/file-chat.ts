/**
 * Filing a chat under a project, or taking it out of one: the sidebar's Move
 * to project, a phone's, and the agent's sidebar_move_chat all come here.
 *
 * A project is one of two things (agent-store/project-store.ts): a chat
 * project, listed on the sidebar's Chat side, or a folder code sessions work
 * in, listed on its Code side. A chat filed under the other kind is listed
 * under neither, so that move is refused; a chat's mode never changes
 * (session/mode.ts).
 *
 * `filedAt` on the session is when it was last moved. A page keeps its own
 * note of a chat's project, which a message sent from it carries: the note is
 * the chat's project only until the chat has been moved here, or a message
 * already on its way would put the chat back where it was.
 */
import type { SessionStore } from "../memory/index.js";
import type { Project } from "../agent-store/index.js";
import type { Session } from "../types.js";
import { ownCopyOf } from "../agency/chat-own-copy.js";
import { agentBindings, isStandingChat } from "./agent-binding.js";
import { sessionModeOf } from "./mode.js";
import { setSessionProject } from "./project.js";

export interface ChatFilingDeps {
  sessionStore: Pick<SessionStore, "load">;
  getOrCreateSession: (id: string) => Session;
  saveSession: (session: Session) => Promise<void>;
}

/** Why `session` cannot be filed under `project` (null: under none), or null when it can. */
export function filingRefusal(session: Pick<Session, "id" | "mode" | "projectId">, project: Pick<Project, "id" | "name" | "codeFolder"> | null): string | null {
  // Listed where they are whatever project they name: an app's session under Apps, an agent's chat under the agent.
  if (session.id.startsWith("ide-")) return "This is an app's own code session. It stays under Apps.";
  const binding = agentBindings().get(session.id);
  if (binding && isStandingChat(binding)) return "This is an agent's own chat. It stays under that agent.";
  const code = sessionModeOf(session) === "code";
  if (project && code !== (project.codeFolder === true)) {
    return code
      ? `${project.name} is a chat project, and this is a code session: it can only go under a project folder.`
      : `${project.name} is a code folder, and this is an ordinary chat: it can only go under a chat project.`;
  }
  // Its work is in a copy of the folder it is leaving, on a branch of its own.
  if (session.projectId !== project?.id && ownCopyOf(session.id)) {
    return "This chat works in its own copy of its project. Merge the copy back or leave it first, then move the chat.";
  }
  return null;
}

/** File chat `id` under `project`, or under none. Resolves once it is saved,
 *  with why not when it is refused; null when it is done. */
export async function fileChat(deps: ChatFilingDeps, id: string, project: Project | null, now = Date.now()): Promise<string | null> {
  // The live copy, the one a running turn saves: changing a copy read from
  // disk lasted only until the chat's next save wrote the old values back.
  const session = deps.getOrCreateSession(id);
  const refusal = filingRefusal(session, project);
  if (refusal) return refusal;
  session.projectId = project?.id;
  session.filedAt = now;
  setSessionProject(id, project?.id);
  await deps.saveSession(session);
  return null;
}
