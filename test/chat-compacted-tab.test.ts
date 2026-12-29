// @vitest-environment happy-dom
//
// A chat compacted from the phone: the desktop tab showing it marks the spot
// and stops showing the size from before. The tab that pressed Compact itself
// marks it once, from the answer, not again from the frame every tab gets.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const js = (name: string) => readFileSync(join(process.cwd(), "public", "js", name), "utf8");
const chats = [{ id: "chat-a", messages: Array(40).fill({}) }, { id: "chat-b", messages: [] }] as Array<Record<string, unknown>>;
const counts = { compactedAt: 30, oldCount: 30, recentCount: 10 };
const frame = (sessionId: string) => ({ type: "chat_compacted", sessionId, ...counts });

let page: { compactActiveChat(): Promise<void>; onFrame(msg: unknown): void };
let apiFetch: ReturnType<typeof vi.fn>;
const updateContextBar = vi.fn();
const status = () => (window as unknown as { lastContextStatus: Record<string, unknown> }).lastContextStatus;
const marks = () => [...document.querySelectorAll("#messages > div")].filter((d) => d.textContent?.includes("context compacted"));

beforeEach(() => {
  document.body.innerHTML = `<div id="context-bar"></div><div id="messages"></div>`;
  for (const c of chats) delete c.compactedAt;
  updateContextBar.mockClear();
  (window as unknown as { lastContextStatus: unknown }).lastContextStatus = { percentage: 80, usedTokens: 800, maxTokens: 1000, level: "compact" };
  apiFetch = vi.fn(async () => ({ json: async () => ({ ok: true, ...counts }) }));
  page = new Function(
    "chats", "activeChat", "apiFetch", "saveChats", "autoScroll", "updateContextBar",
    `${js("shared-escape.js")}\n${js("chat-helpers.js")}\n${js("chat-ws-handler.js")}
     function handleAgentFeedEvent() {}
     return { compactActiveChat, onFrame: (msg) => dispatchChatWsNonEvent(msg) };`,
  )(chats, chats[0], apiFetch, () => {}, () => {}, updateContextBar);
});

describe("chat_compacted in a desktop tab", () => {
  it("marks the chat on screen and drops the reading from before", () => {
    page.onFrame(frame("chat-a"));
    expect(marks()).toHaveLength(1);
    expect(marks()[0].textContent).toContain("every message stays in this chat; the agent now gets a summary of the older 30 and the last 10 in full");
    expect(status()).toMatchObject({ stale: true, compacted: true });
    expect(updateContextBar).toHaveBeenCalledOnce();
    expect(chats[0].compactedAt).toBe(30);
  });

  it("notes a chat that is not on screen without touching the one that is", () => {
    page.onFrame(frame("chat-b"));
    expect(chats[1].compactedAt).toBe(30);
    expect(marks()).toHaveLength(0);
    expect(status().stale).toBeUndefined();
  });

  it("marks its own compact once, whichever arrives first", async () => {
    apiFetch.mockImplementationOnce(async () => { page.onFrame(frame("chat-a")); return { json: async () => ({ ok: true, ...counts }) }; });
    await page.compactActiveChat();
    page.onFrame(frame("chat-a"));
    expect(marks()).toHaveLength(1);
  });

  it("still hears the phone's compact after its own was refused", async () => {
    apiFetch.mockResolvedValueOnce({ json: async () => ({ ok: false, reason: "A turn is running. Compact when it finishes." }) });
    await page.compactActiveChat();
    expect(marks()).toHaveLength(0);
    page.onFrame(frame("chat-a"));
    expect(marks()).toHaveLength(1);
  });
});
