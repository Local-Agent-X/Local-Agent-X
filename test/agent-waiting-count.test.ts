// @vitest-environment happy-dom
//
// The count beside a personal agent's name in the sidebar (public/js/
// personal-agents.js, inbox-agents.js): how many of its inbox items are
// waiting for the user's answer, the same number as the pill in its chat.
import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const agentsSrc = readFileSync(join(here, "../public/js/personal-agents.js"), "utf8");
const inboxSrc = readFileSync(join(here, "../public/js/inbox-agents.js"), "utf8");

type Item = { id: string; needsYou?: boolean; resolvedAt?: number; from?: { agentId: string; name: string } };

const agentList = [
  { id: "tpl-bob", name: "Bob", chatId: "chat-bob", description: "Mail" },
  { id: "tpl-steve", name: "Steve", chatId: "chat-steve", description: "Travel" },
];

describe("the waiting count beside an agent in the sidebar", () => {
  let items: Item[];
  let paintWaiting: () => void;

  const apiFetch = async (url: string) => ({ ok: true, json: async () => (url === "/api/personal-agents" ? { agents: agentList } : {}) });
  const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
  const countOf = (name: string): string | null => {
    const row = Array.from(document.querySelectorAll(".agent-item")).find((r) => r.querySelector(".chat-title")?.textContent === name);
    return row?.querySelector(".agent-waiting")?.textContent ?? null;
  };

  beforeEach(async () => {
    document.body.innerHTML = `<div id="agents-list"></div><span id="agent-inbox-pill" style="display:none"></span><button id="agent-menu-btn"></button>`;
    items = [];
    (window as { activeChat?: unknown }).activeChat = null;
    const chats = [{ id: "chat-bob", title: "Bob", messages: [] }, { id: "chat-steve", title: "Steve", messages: [] }];
    const loaded = new Function(
      "apiFetch", "chats", "saveChats", "setInterval", "getItems", "inboxIsPinned",
      `var _inboxItems;\n${agentsSrc}\nwindow.laxPersonalAgents = laxPersonalAgents;\n${inboxSrc}\n`
      + `return function () { _inboxItems = getItems(); paintAgentWaiting(); };`,
    )(apiFetch, chats, () => {}, () => 1, () => items, (n: Item) => !!n.needsYou && !n.resolvedAt);
    paintWaiting = loaded;
    await flush();
  });

  it("shows how many items from that agent are waiting, and none for an agent with nothing waiting", () => {
    items = [
      { id: "a", needsYou: true, from: { agentId: "tpl-bob", name: "Bob" } },
      { id: "b", needsYou: true, from: { agentId: "tpl-bob", name: "Bob" } },
      { id: "c", needsYou: false, from: { agentId: "tpl-bob", name: "Bob" } },
      { id: "d", needsYou: true, resolvedAt: 1, from: { agentId: "tpl-steve", name: "Steve" } },
      { id: "e", needsYou: true },
    ];
    paintWaiting();
    expect(countOf("Bob")).toBe("2");
    expect(countOf("Steve")).toBeNull();
  });

  it("blinks the agent's dot in the attention colour while something waits, not the accent it works in", () => {
    const dotOf = (name: string) => Array.from(document.querySelectorAll(".agent-item")).find((r) => r.querySelector(".chat-title")?.textContent === name)?.querySelector(".chat-dot");
    items = [{ id: "a", needsYou: true, from: { agentId: "tpl-bob", name: "Bob" } }];
    paintWaiting();
    expect(dotOf("Bob")?.className).toBe("chat-dot needs-you");
    expect(dotOf("Steve")).toBeFalsy();
    items = [];
    paintWaiting();
    expect(dotOf("Bob")).toBeFalsy();
  });

  it("goes away when the user has answered the last one", () => {
    items = [{ id: "a", needsYou: true, from: { agentId: "tpl-bob", name: "Bob" } }];
    paintWaiting();
    expect(countOf("Bob")).toBe("1");
    items = [{ id: "a", needsYou: true, resolvedAt: 2, from: { agentId: "tpl-bob", name: "Bob" } }];
    paintWaiting();
    expect(countOf("Bob")).toBeNull();
  });

  it("matches the pill in the agent's own chat", () => {
    (window as { activeChat?: unknown }).activeChat = { id: "chat-bob" };
    items = [{ id: "a", needsYou: true, from: { agentId: "tpl-bob", name: "Bob" } }, { id: "b", needsYou: true, from: { agentId: "tpl-bob", name: "Bob" } }];
    paintWaiting();
    expect(document.getElementById("agent-inbox-pill")!.textContent).toBe("2 waiting for you");
    expect(countOf("Bob")).toBe("2");
  });
});
