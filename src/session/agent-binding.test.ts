/**
 * A personal agent's standing chat reaches only that agent's tools; every
 * other session is untouched. The fence fails shut: a bound chat whose agent
 * is gone, or with nothing registered to say what the agent holds, reaches no
 * tool at all.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  _setAgentBindingsForTest, boundAgentIdentity, boundAgentOf, boundAgentToolRefusal, createAgentBindingStore,
  setBoundAgentSource, type AgentBindingStore,
} from "./agent-binding.js";
import { checkSessionPolicy } from "./policy.js";
import { hiddenForSession } from "../tool-registry.js";

const CHAT = "chat-steve";
const OTHER = "chat-someone-else";
let file = "";
let store: AgentBindingStore;

beforeEach(() => {
  file = join(mkdtempSync(join(tmpdir(), "lax-agent-binding-")), "bindings.json");
  store = createAgentBindingStore(file);
  _setAgentBindingsForTest(store);
  setBoundAgentSource({
    allowsTool: (agentId, name) => agentId === "tpl-steve" && name === "memory_search",
    identity: (agentId) => (agentId === "tpl-steve" ? "You are Steve." : undefined),
  });
});

afterEach(() => {
  _setAgentBindingsForTest(null);
  setBoundAgentSource(null);
});

describe("the binding store", () => {
  it("links a chat to its agent, both ways, on disk", () => {
    store.set(CHAT, "tpl-steve");
    expect(store.get(CHAT)?.agentId).toBe("tpl-steve");
    expect(store.chatOf("tpl-steve")).toBe(CHAT);
    expect(store.get(OTHER)).toBeNull();
    expect(store.chatOf("tpl-dotty")).toBeNull();
    expect(createAgentBindingStore(file).get(CHAT)?.agentId).toBe("tpl-steve");
  });

  it("refuses an id that is not a session id", () => {
    expect(() => store.set("../escape", "tpl-steve")).toThrow();
    expect(store.get("../escape")).toBeNull();
  });

  it("removing an agent leaves its chat an ordinary one, and touches no file when it had none", () => {
    store.set(CHAT, "tpl-steve");
    store.set("chat-dotty", "tpl-dotty");
    store.clearAgent("tpl-steve");
    expect(store.get(CHAT)).toBeNull();
    expect(store.get("chat-dotty")?.agentId).toBe("tpl-dotty");
    const before = readFileSync(file, "utf8");
    store.clearAgent("tpl-nobody");
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("sees its own write at once, though reads are reused for a moment", () => {
    expect(store.get(CHAT)).toBeNull();
    store.set(CHAT, "tpl-steve");
    expect(store.get(CHAT)?.agentId).toBe("tpl-steve");
  });

  it("holds a read rather than opening the file for every tool it is asked about", () => {
    store.set(CHAT, "tpl-steve");
    writeFileSync(file, JSON.stringify({ bindings: {} }));
    expect(store.get(CHAT)?.agentId).toBe("tpl-steve");
  });
});

describe("the fence on a bound chat", () => {
  beforeEach(() => { store.set(CHAT, "tpl-steve"); });

  it("leaves every session that is no personal agent's chat exactly as it was", () => {
    expect(boundAgentOf(OTHER)).toBeUndefined();
    expect(boundAgentOf(undefined)).toBeUndefined();
    for (const name of ["memory_search", "email_send", "bash"]) {
      expect(boundAgentToolRefusal(name, OTHER), name).toBeUndefined();
      expect(hiddenForSession(name, OTHER), name).toBeUndefined();
      expect(checkSessionPolicy(OTHER, name), name).toBeNull();
    }
    expect(boundAgentIdentity(OTHER)).toBe("");
  });

  it("admits the agent's tools and refuses the rest, in the schema and at dispatch", () => {
    expect(boundAgentOf(CHAT)).toBe("tpl-steve");
    expect(hiddenForSession("memory_search", CHAT)).toBeUndefined();
    expect(checkSessionPolicy(CHAT, "memory_search")).toBeNull();
    expect(hiddenForSession("email_send", CHAT)).toMatch(/not one of this agent's tools/);
    expect(checkSessionPolicy(CHAT, "email_send")).toMatch(/^Blocked: "email_send" is not one of this agent's tools/);
  });

  it("says who the agent is", () => {
    expect(boundAgentIdentity(CHAT)).toBe("You are Steve.");
  });

  it("fails shut when the agent is gone", () => {
    store.set(CHAT, "tpl-deleted");
    expect(hiddenForSession("memory_search", CHAT)).toMatch(/not one of this agent's tools/);
    expect(checkSessionPolicy(CHAT, "memory_search")).not.toBeNull();
    expect(boundAgentIdentity(CHAT)).toBe("");
  });

  it("fails shut when nothing is registered to say what the agent holds", () => {
    setBoundAgentSource(null);
    expect(hiddenForSession("memory_search", CHAT)).toMatch(/not one of this agent's tools/);
    expect(checkSessionPolicy(CHAT, "memory_search")).not.toBeNull();
  });

  it("an in-editor session keeps its own rule", () => {
    expect(hiddenForSession("memory_search", "ide-some-app")).toBeUndefined();
  });
});
