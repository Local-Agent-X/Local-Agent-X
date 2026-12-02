/**
 * A personal agent synced from another computer gets its chat here: the one
 * its record names, the one this computer has, or a new one. Which chat is
 * whose stays this computer's call: a chat of another agent is never taken.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "lax-chat-home-"));
process.env.LAX_DATA_DIR = dataDir;

const { AgentTemplateStore } = await import("../agent-store/index.js");
const { _setAgentBindingsForTest, agentBindings, createAgentBindingStore } = await import("../session/agent-binding.js");
const { homeStandingChats } = await import("./personal-chat-home.js");
const personal = await import("./personal.js");

const store = AgentTemplateStore.getInstance();
const made: string[] = [];
let computer = 0;

/** A fresh binding file: another computer, or this one before anything was bound. */
function onAnotherComputer(): void {
  _setAgentBindingsForTest(createAgentBindingStore(join(dataDir, `bindings-${++computer}.json`)));
}

/** An agent record as sync brings it: made elsewhere, with or without its chat named. */
function synced(name: string, chatId?: string): string {
  const template = store.create({
    name, role: name.toLowerCase(), description: "Handles my email.", systemPrompt: "", allowedTools: [],
    personal: { jobs: [{ id: "job-1", name: "Email", purpose: "Handles my email." }], ...(chatId ? { chatId } : {}) },
  });
  made.push(template.id);
  return template.id;
}

const chatOfRecord = (id: string) => store.get(id)?.personal?.chatId;
const noChats = () => undefined;

beforeEach(onAnotherComputer);
afterEach(() => {
  for (const id of made.splice(0)) store.delete(id);
  _setAgentBindingsForTest(null);
});

describe("homeStandingChats", () => {
  it("names the agent's chat in its record when it is made, so the chat travels with it", () => {
    const agent = personal.createPersonalAgent({ name: "Steve", job: "Manage my email.", chatId: "chat-steve" });
    made.push(agent.id);
    expect(chatOfRecord(agent.id)).toBe("chat-steve");
  });

  it("binds the chat a synced agent's record names, and starts nothing", () => {
    const id = synced("Steve", "chat-from-the-other-pc");
    expect(homeStandingChats(() => 4)).toEqual([]);
    expect(agentBindings().chatOf(id)).toBe("chat-from-the-other-pc");
    expect(personal.listPersonalAgents().find((a) => a.id === id)?.chatId).toBe("chat-from-the-other-pc");
  });

  it("starts a chat for an agent that has none anywhere, names it in the record, and does it once", () => {
    const id = synced("Steve");
    const started = homeStandingChats(noChats);
    expect(started).toHaveLength(1);
    expect(started[0].name).toBe("Steve");
    expect(agentBindings().chatOf(id)).toBe(started[0].chatId);
    expect(chatOfRecord(id)).toBe(started[0].chatId);
    expect(homeStandingChats(noChats)).toEqual([]);
    // The other computer then binds that same chat.
    onAnotherComputer();
    expect(homeStandingChats(noChats)).toEqual([]);
    expect(agentBindings().chatOf(id)).toBe(started[0].chatId);
  });

  it("names this computer's chat in a record that names none", () => {
    const id = synced("Bobby");
    agentBindings().set("chat-bobby-here", id);
    expect(homeStandingChats(noChats)).toEqual([]);
    expect(chatOfRecord(id)).toBe("chat-bobby-here");
  });

  it("never takes a chat that belongs to another agent", () => {
    const other = synced("Dotty");
    agentBindings().set("chat-dotty", other);
    const id = synced("Steve", "chat-dotty");
    const started = homeStandingChats(noChats);
    expect(agentBindings().get("chat-dotty")?.agentId).toBe(other);
    expect(started.map((chat) => chat.name)).toEqual(["Steve"]);
    expect(agentBindings().chatOf(id)).toBe(started[0].chatId);
  });

  it("when both computers had a chat for it, the one with a conversation wins", () => {
    // This computer's chat is empty; the record names the other's, talked in.
    const id = synced("Steve", "chat-talked-in");
    agentBindings().set("chat-empty-here", id);
    homeStandingChats((chatId) => (chatId === "chat-talked-in" ? 6 : 0));
    expect(agentBindings().chatOf(id)).toBe("chat-talked-in");
    expect(agentBindings().get("chat-empty-here")).toBeNull();
    // The other way round: this computer's chat has the conversation, and the record is changed to it.
    const bob = synced("Bob", "chat-empty-there");
    agentBindings().set("chat-bob-here", bob);
    homeStandingChats((chatId) => (chatId === "chat-bob-here" ? 3 : 0));
    expect(agentBindings().chatOf(bob)).toBe("chat-bob-here");
    expect(chatOfRecord(bob)).toBe("chat-bob-here");
  });

  it("with both chats talked in, keeps this computer's and changes nothing", () => {
    const id = synced("Steve", "chat-there");
    agentBindings().set("chat-here", id);
    homeStandingChats(() => 2);
    expect(agentBindings().chatOf(id)).toBe("chat-here");
    expect(chatOfRecord(id)).toBe("chat-there");
  });
});
