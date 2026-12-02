/**
 * A personal agent's standing chat on every computer that syncs the user's
 * agents. The agent itself travels in agent-templates.json (sync/constants.ts
 * BRAIN_JSON_FILES), but which chat is whose is session/agent-binding.ts, a
 * file of this computer that sync never carries: it is what fences a chat to
 * its agent's tools, so another computer, or anything able to write the sync
 * repo, must not decide it. An agent made on one computer arrived on the other
 * with no chat at all, and could not be talked to there.
 *
 * So the agent's record also names its chat (`personal.chatId`), and each
 * computer homes that chat here: it binds the chat the agent names, whose log
 * session sync brings over; it names the chat it has when the record names
 * none; and for an agent with neither (made before the record named it) it
 * starts one. A chat that already belongs to another agent is never taken.
 * When two computers each had a chat for the agent, the one with a
 * conversation in it wins, so no history is put out of reach; with both or
 * neither talked in, this computer keeps its own.
 *
 * Owns that reconciliation only: the agents are agents/personal.ts, the
 * binding file is session/agent-binding.ts, saving a chat is the caller's.
 */
import { randomBytes } from "node:crypto";
import { AgentTemplateStore } from "../agent-store/index.js";
import { agentBindings } from "../session/agent-binding.js";
import { isPinnableSessionId } from "../session/model-pin.js";
import { isPersonalAgent, type PersonalAgentTemplate } from "./personal.js";

/** What this computer knows about a chat: how many messages it holds, or
 *  undefined when there is no such chat here. */
export type MessagesIn = (chatId: string) => number | undefined;

/** A chat started here for an agent that had none, for the caller to save. */
export interface ChatStartedForAgent {
  chatId: string;
  name: string;
}

const newChatId = (): string => `chat-${randomBytes(8).toString("hex")}`;

function talkedIn(messagesIn: MessagesIn, chatId: string): boolean {
  return (messagesIn(chatId) ?? 0) > 0;
}

/** The chat this agent's record names, when it is one this computer may bind to it. */
function namedChat(template: PersonalAgentTemplate): string | undefined {
  const named = template.personal.chatId;
  if (!isPinnableSessionId(named)) return undefined;
  const owner = agentBindings().get(named);
  return !owner || owner.agentId === template.id ? named : undefined;
}

function nameChat(store: AgentTemplateStore, template: PersonalAgentTemplate, chatId: string): void {
  store.update(template.id, { personal: { ...template.personal, chatId } });
}

/** Home one agent's chat; returns the chat started for it, if one was. */
function homeOne(store: AgentTemplateStore, template: PersonalAgentTemplate, messagesIn: MessagesIn): ChatStartedForAgent | undefined {
  const bindings = agentBindings();
  const local = bindings.chatOf(template.id);
  const named = namedChat(template);
  if (local && local === named) return undefined;
  if (!local && named) { bindings.set(named, template.id); return undefined; }
  if (!local) {
    const chatId = newChatId();
    bindings.set(chatId, template.id);
    nameChat(store, template, chatId);
    return { chatId, name: template.name };
  }
  // This computer has a chat for it. The record names none (or one it may not
  // take): it names this one. It names another: the one talked in wins.
  if (!named) { if (template.personal.chatId !== local) nameChat(store, template, local); return undefined; }
  if (talkedIn(messagesIn, named) && !talkedIn(messagesIn, local)) {
    bindings.unbind(local);
    bindings.set(named, template.id);
  } else if (talkedIn(messagesIn, local) && !talkedIn(messagesIn, named)) {
    nameChat(store, template, local);
  }
  return undefined;
}

/** Give every personal agent its standing chat on this computer. Cheap when
 *  nothing is missing (no write). Returns the chats started here, which the
 *  caller saves as empty chats titled with the agent's name. */
export function homeStandingChats(messagesIn: MessagesIn, store = AgentTemplateStore.getInstance()): ChatStartedForAgent[] {
  const started: ChatStartedForAgent[] = [];
  for (const template of store.list().filter(isPersonalAgent)) {
    const chat = homeOne(store, template, messagesIn);
    if (chat) started.push(chat);
  }
  return started;
}
