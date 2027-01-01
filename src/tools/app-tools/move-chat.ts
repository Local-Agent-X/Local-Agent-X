/**
 * sidebar_move_chat: put a chat under a project or a code folder in the
 * sidebar, or take it out of one. Asked to move a code session under the repo
 * it worked on, an agent had no tool for it, and the repo was not one of the
 * sidebar's folders either (2027-01-01): a folder named by its path is added.
 */
import { isAbsolute } from "node:path";
import { broadcastProjectsChanged, codeFolderAt, codeFolderProject } from "../../agent-store/code-folder-project.js";
import { ProjectStore, type Project } from "../../agent-store/index.js";
import { filingRefusal, fileChat } from "../../session/file-chat.js";
import { sessionModeOf } from "../../session/mode.js";
import { codeSessionFolder } from "../../session/project-folder.js";
import { boundChatRemoval, isListedChat } from "../../session/remove.js";
import { sessionIdOf } from "../../tool-execution/internal-args.js";
import type { Session, ToolDefinition } from "../../types.js";
import { chatsNamed, err, ok, titleOf } from "./shared.js";

const OUT = "none";

/** What `to` names among `projects`: by id or whole name, else by part of one. */
function projectsNamed(projects: readonly Project[], to: string): Project[] {
  const t = to.toLowerCase();
  const exact = projects.filter((p) => p.id === to || p.name.trim().toLowerCase() === t);
  return exact.length > 0 ? exact : projects.filter((p) => p.name.toLowerCase().includes(t));
}

/** Did the user write this very path, not a longer one it is the start of? */
function wroteThePath(typed: readonly string[], path: string): boolean {
  const plain = (text: string) => text.replace(/[\\/]+/g, "/").toLowerCase();
  const wanted = plain(path).replace(/\/$/, "");
  return typed.some((text) => {
    const said = plain(text);
    for (let at = said.indexOf(wanted); at >= 0; at = said.indexOf(wanted, at + 1)) {
      if (!/^\/?[\w.-]*\w/.test(said.slice(at + wanted.length))) return true;
    }
    return false;
  });
}

const names = (projects: readonly Project[]) => projects.map((p) => `"${p.name}"`).join(", ") || "none yet";

/** Where a chat of this kind can go by the words in `to`, or what to tell the agent. */
async function placeFor(session: Session, to: string): Promise<{ project: Project } | { problem: string }> {
  const store = ProjectStore.getInstance();
  const code = sessionModeOf(session) === "code";
  if (isAbsolute(to)) {
    if (!code) return { problem: "This is an ordinary chat, which goes under a chat project, not a folder. To carry its work on in that folder, use code_handoff." };
    const folder = codeSessionFolder(to);
    if (!folder) return { problem: `${to} is not a folder on this computer.` };
    // Asked before the folder is added, so a move that cannot happen adds nothing.
    const refusal = filingRefusal(session, { id: "", name: to, codeFolder: true });
    return refusal ? { problem: refusal } : { project: await codeFolderProject(folder, store) };
  }
  const fits = store.list().filter((p) => (p.codeFolder === true) === code);
  const found = projectsNamed(fits, to);
  if (found.length === 1) return { project: found[0] };
  if (found.length > 1) return { problem: `"${to}" fits more than one: ${names(found)}. Call again with the whole name, or ask the user which.` };
  return {
    problem: code
      ? `No code folder in the sidebar is called "${to}". There are: ${names(fits)}. To add one, pass the folder's full path.`
      : `No chat project is called "${to}". There are: ${names(fits)}. project_create makes one.`,
  };
}

/** The chat to move: the one named, or the one this is asked in. */
function chatMeant(wanted: string, current: string | undefined): { id: string } | { problem: string } {
  const listed = boundChatRemoval()!.sessionStore.list().filter(isListedChat);
  if (!wanted) return current ? { id: current } : { problem: "Say which chat to move: pass `chat`." };
  const found = chatsNamed(listed, wanted);
  if (found.length === 1) return { id: found[0].id };
  if (found.length === 0) return { problem: `No chat in the sidebar matches "${wanted}".` };
  return { problem: `"${wanted}" fits more than one chat: ${found.slice(0, 15).map((c) => `"${titleOf(c)}" (id ${c.id})`).join(", ")}. Call again with the id, or ask the user which.` };
}

export const sidebarMoveChat: ToolDefinition = {
  name: "sidebar_move_chat",
  description:
    "Move a chat in the sidebar: put this conversation, or another one, under a project or a repo's folder, or take it out of one. Use for 'move this chat into the folder for that repo', 'put this conversation under my Shop project', 'file this session under agentxos'. A code session goes under a project folder; pass the repo's full path and the folder is added to the sidebar if it is not there. An ordinary chat goes under a chat project, by name. It moves the conversation only, no files, and the same chat carries on. For email or files use their own tools.",
  parameters: {
    type: "object",
    properties: {
      to: { type: "string", description: `Where to: a project's or folder's name, the full path of a folder (code sessions), or "${OUT}" to take the chat out of its project.` },
      chat: { type: "string", description: "The chat's id or title. Leave out for the chat you are in." },
    },
    required: ["to"],
  },
  // A code session works in its folder, and may read that folder's own .env
  // files (security/layer/file-access.ts). One the user has not put on the
  // sidebar is theirs to allow, unless they wrote the path themselves.
  confirmWithUser: (args, { typed }) => {
    const to = String(args.to ?? "").trim();
    const folder = isAbsolute(to) ? codeSessionFolder(to) : undefined;
    if (!folder || codeFolderAt(folder, ProjectStore.getInstance()) || wroteThePath(typed ?? [], to)) return null;
    return `The agent wants to add the folder ${folder} to your sidebar and move a code session under it. That session then works there, and can read the folder's own .env files.`;
  },
  async execute(args: Record<string, unknown>) {
    const deps = boundChatRemoval();
    if (!deps) return err("The chat lists aren't available yet. Try again in a moment.");
    const to = String(args.to ?? "").trim();
    if (!to) return err("Say where to move the chat: pass `to`.");
    const current = sessionIdOf(args);
    const meant = chatMeant(String(args.chat ?? "").trim(), current);
    if ("problem" in meant) return err(meant.problem);

    const session = deps.getOrCreateSession(meant.id);
    const place = to.toLowerCase() === OUT ? { project: null } : await placeFor(session, to);
    if ("problem" in place) return err(place.problem);
    const { project } = place;
    const refused = await fileChat(deps, meant.id, project);
    if (refused) return err(refused);

    await broadcastProjectsChanged();
    try {
      const { broadcastAll } = await import("../../chat-ws/index.js");
      broadcastAll({ type: "chat_list_changed", at: Date.now() });
    } catch { /* open windows pick the change up on their next list sync */ }
    const which = meant.id === current ? "This chat" : `"${titleOf(session)}"`;
    if (!project) return ok(`${which} is out of its project now.`);
    const works = project.codeFolder ? ` From its next message it works in ${project.workspace}.` : "";
    return ok(`${which} is under ${project.name} in the sidebar now.${works}`);
  },
};
