/**
 * sidebar_restore_chat: take back a chat's Delete (session/remove.ts). Without
 * it an agent asked for a deleted chat found its own way, a rename through the
 * API: the server listed the chat again, the window it was deleted in went on
 * hiding it, and the agent reported it restored.
 */
import type { SessionMetadata } from "../../memory/session-metadata-cache.js";
import { boundChatRemoval, deletedChats, isListedChat, restoreChatToLists } from "../../session/remove.js";
import type { ToolDefinition } from "../../types.js";
import { err, ok } from "./shared.js";

const MAX_LISTED = 15;

const titleOf = (chat: SessionMetadata) => chat.title.trim() || "New chat";

/** The chats `wanted` names: by id, else by whole title, else by part of one. */
function chatsNamed<T extends SessionMetadata>(chats: readonly T[], wanted: string): T[] {
  const w = wanted.toLowerCase();
  const byId = chats.filter((c) => c.id === wanted);
  if (byId.length > 0) return byId;
  const whole = chats.filter((c) => titleOf(c).toLowerCase() === w);
  return whole.length > 0 ? whole : chats.filter((c) => titleOf(c).toLowerCase().includes(w));
}

function describeChats(chats: readonly SessionMetadata[]): string {
  const lines = chats.slice(0, MAX_LISTED).map((c) => {
    const when = c.removedAt === undefined ? "not deleted" : `deleted ${new Date(c.removedAt).toLocaleString()}`;
    return `- "${titleOf(c)}" (id ${c.id}), ${when}, ${c.messageCount} message(s)`;
  });
  if (chats.length > MAX_LISTED) lines.push(`…and ${chats.length - MAX_LISTED} more; name one by its title to find it.`);
  return lines.join("\n");
}

function whereListed(chat: SessionMetadata): string {
  if (chat.projectId) return "under its project";
  return chat.mode === "code" ? "on the Code side" : "in Conversations";
}

export const sidebarRestoreChat: ToolDefinition = {
  name: "sidebar_restore_chat",
  description:
    "Restore a deleted chat: bring a conversation the user deleted back to the sidebar and their other devices, with all its messages. Use to undo a chat deletion ('bring back the chat I deleted', 'undelete that conversation'). Call it with no `chat` to see the deleted chats, most recent first; this changes nothing. Then call it with the one the user means. If their words fit more than one, such as two deleted moments apart, ask which. A chat the user erased permanently cannot be restored. For a deleted file use restore_file.",
  parameters: {
    type: "object",
    properties: {
      chat: { type: "string", description: "The chat's id or title. Leave out to list the deleted chats." },
    },
  },
  async execute(args: Record<string, unknown>) {
    const deps = boundChatRemoval();
    if (!deps) return err("The chat lists aren't available yet. Try again in a moment.");
    const deleted = deletedChats(deps.sessionStore);
    const wanted = String(args.chat ?? "").trim();
    if (!wanted) {
      if (deleted.length === 0) return ok("There are no deleted chats to restore.");
      return ok(`Deleted chats, most recent first. Nothing was restored yet.\n${describeChats(deleted)}`);
    }

    // A listed chat can be the one meant: a window that deleted it while the
    // server was out of reach hides it, and the server never heard.
    const matches = [deleted, deps.sessionStore.list().filter(isListedChat)]
      .map((chats) => chatsNamed(chats, wanted))
      .find((found) => found.length > 0) ?? [];
    if (matches.length === 0) {
      return err(`No chat matches "${wanted}". Call this with no \`chat\` to see the deleted ones. One that was erased permanently cannot be restored.`);
    }
    if (matches.length > 1) {
      return ok(`Nothing was restored: "${wanted}" fits more than one chat. Call again with the id of the one the user means, or ask them.\n${describeChats(matches)}`);
    }

    const chat = matches[0];
    if (!await restoreChatToLists(deps, chat.id)) return err(`"${titleOf(chat)}" is no longer on this computer, so it could not be restored.`);
    try {
      const { broadcastAll } = await import("../../chat-ws/index.js");
      broadcastAll({ type: "chat_list_changed", at: Date.now() });
    } catch { /* open windows pick the change up on their next list sync */ }
    return ok(`Restored "${titleOf(chat)}" (${chat.messageCount} message(s)). It is back ${whereListed(chat)} in the sidebar.`);
  },
};
