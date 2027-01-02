/** When each project was last used: its newest listed chat, else when the
 *  project itself last changed. For its page and the lists of projects. */
import type { Project } from "../../agent-store/index.js";
import type { SessionStore } from "../../memory/index.js";
import { isListedChat } from "../../session/remove.js";

export function projectActivity(sessionStore: Pick<SessionStore, "list">): (project: Pick<Project, "id" | "updatedAt">) => number {
  const newest = new Map<string, number>();
  for (const chat of sessionStore.list()) {
    if (!chat.projectId || !isListedChat(chat)) continue;
    newest.set(chat.projectId, Math.max(newest.get(chat.projectId) ?? 0, chat.updatedAt));
  }
  return (project) => newest.get(project.id) ?? project.updatedAt;
}
