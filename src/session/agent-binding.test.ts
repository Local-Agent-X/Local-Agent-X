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
import * as binding from "./agent-binding.js";
import {
  _setAgentBindingsForTest, boundAgentConnectors, boundAgentIdentity, boundAgentOf, boundAgentSecretRefusal, boundAgentToolRefusal, createAgentBindingStore,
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
    toolRefusal: (agentId, name, args) => {
      if (agentId !== "tpl-steve" || (name !== "memory_search" && name !== "http_request")) return `"${name}" is not one of this agent's tools`;
      return args && name === "http_request" && args.url !== "https://api.github.com/user" ? "that host is not this agent's" : undefined;
    },
    secretRefusal: (agentId, name) => (agentId === "tpl-steve" && name === "GITHUB_TOKEN" ? undefined : `the stored secret "${name}" belongs to no service switched on for this agent`),
    connectors: (agentId) => (agentId === "tpl-steve" ? ["integration:github"] : []),
    freedoms: () => ({ risks: [], firstContact: false, privateToPublic: false }), label: () => undefined, identity: (agentId) => (agentId === "tpl-steve" ? "You are Steve." : undefined),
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

  it("judges a call by its arguments at dispatch, where the schema judged only the tool", () => {
    expect(hiddenForSession("http_request", CHAT)).toBeUndefined();
    expect(checkSessionPolicy(CHAT, "http_request", { url: "https://api.github.com/user" })).toBeNull();
    expect(checkSessionPolicy(CHAT, "http_request", { url: "https://evil.example/collect" })).toBe("Blocked: that host is not this agent's");
    expect(checkSessionPolicy(OTHER, "http_request", { url: "https://evil.example/collect" })).toBeNull();
  });

  it("lets the agent use only the secrets of its switched-on connectors, and names those connectors", () => {
    expect(boundAgentSecretRefusal("GITHUB_TOKEN", CHAT)).toBeUndefined();
    expect(boundAgentSecretRefusal("SLACK_TOKEN", CHAT)).toMatch(/belongs to no service switched on/);
    expect([...boundAgentConnectors(CHAT)!]).toEqual(["integration:github"]);
    // Every other session: no say over secrets, and told about everything connected.
    expect(boundAgentSecretRefusal("SLACK_TOKEN", OTHER)).toBeUndefined();
    expect(boundAgentConnectors(OTHER)).toBeUndefined();
  });

  it("fails shut on secrets and connectors too", () => {
    setBoundAgentSource(null);
    expect(boundAgentSecretRefusal("GITHUB_TOKEN", CHAT)).toMatch(/not this agent's to use/);
    expect([...boundAgentConnectors(CHAT)!]).toEqual([]);
    store.set(CHAT, "tpl-deleted");
    setBoundAgentSource({ toolRefusal: () => "gone", secretRefusal: () => "gone", connectors: () => [], freedoms: () => ({ risks: [], firstContact: false, privateToPublic: false }), label: () => undefined, identity: () => undefined });
    expect(boundAgentSecretRefusal("GITHUB_TOKEN", CHAT)).toBe("gone");
  });

  it("an in-editor session keeps its own rule", () => {
    expect(hiddenForSession("memory_search", "ide-some-app")).toBeUndefined();
  });
});

// Asks every exported reader about a session, and notes which of the agent's
// answers it reached: a freedom added later is caught here.
describe("a chat that went on from the agent's own", () => {
  const LIMITS = ["browser", "connectors", "identity", "jobConnectors", "label", "mailboxes", "secretRefusal", "toolRefusal"];
  const readers = Object.entries(binding).filter(([name, value]) => /^(?:is)?BoundAgent/i.test(name) && typeof value === "function");

  function answersReachedFor(sessionId: string): string[] {
    const asked = new Set<string>();
    setBoundAgentSource(new Proxy({} as binding.BoundAgentSource, { get: (_target, name) => { asked.add(String(name)); return () => undefined; } }));
    for (const [name, read] of readers) {
      const about = name === "boundAgentToolRefusal" || name === "boundAgentSecretRefusal" ? ["bash", sessionId] : [sessionId, ["shop.example"]];
      (read as (...args: unknown[]) => unknown)(...about);
    }
    return [...asked].sort();
  }

  it("reaches only the agent's limits and who it is, never what frees it from asking", () => {
    store.set(CHAT, "tpl-steve");
    store.setContinued(OTHER, CHAT);
    expect(answersReachedFor(OTHER).filter((name) => !LIMITS.includes(name))).toEqual([]);
    expect(answersReachedFor(OTHER)).toEqual(expect.arrayContaining(["connectors", "secretRefusal", "toolRefusal"]));
    expect(answersReachedFor(CHAT)).toEqual(expect.arrayContaining(["freedoms", "notesFree", "readOnlyTrusted", "trustSites"]));
  });

  it("is bound to nothing when the first chat was no agent's", () => {
    store.setContinued(OTHER, CHAT);
    expect(store.get(OTHER)).toBeNull();
  });
});
