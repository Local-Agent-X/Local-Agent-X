// @vitest-environment happy-dom
//
// The context bar of a chat opened after a restart: its last reading comes
// from the server, as the phone's does, and another chat's is never shown.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(join(process.cwd(), "public", "js", "chat-status-bar-indicators.js"), "utf8");
const reading = (percentage: number) => ({ known: true, percentage, level: "ok", usedTokens: percentage * 1000, maxTokens: 100_000 });
const chat = (id: string) => ({ id, messages: [{}, {}] as object[] }) as { id: string; messages: object[]; _needsHydrate?: boolean; compactedAt?: number };

let page: { showChatContext(c: unknown): Promise<void>; updateContextBar(e?: unknown): void };
const answers = new Map<string, () => Promise<unknown>>();
const apiFetch = vi.fn(async (path: string) => {
  const answer = answers.get(path);
  return answer ? { ok: true, json: answer } : { ok: false, json: async () => ({ error: "Session not found" }) };
});
const answer = (id: string, body: unknown) => answers.set(`/api/sessions/${id}/context`, async () => body);
const bar = () => document.getElementById("context-bar")!;
const shown = () => (bar().style.display === "none" ? null : bar().querySelector(".ctx-reading")!.textContent);

beforeEach(() => {
  document.body.innerHTML = `<div id="input-area"></div>`;
  (window as unknown as { lastContextStatus: unknown }).lastContextStatus = null;
  answers.clear();
  apiFetch.mockClear();
  page = new Function("apiFetch", "activeChat", `${source}\nreturn { showChatContext, updateContextBar };`)(apiFetch, null);
});

describe("the context bar when a chat is opened", () => {
  it("shows the chat's last reading, also for one the list knows by name only", async () => {
    answer("a", reading(40));
    await page.showChatContext({ ...chat("a"), messages: [], _needsHydrate: true });
    expect(shown()).toBe("40% context");
  });

  it("never shows the last chat's reading on another", async () => {
    answer("a", reading(40));
    answer("b", { known: false });
    await page.showChatContext(chat("a"));
    await page.showChatContext(chat("b"));
    expect(shown()).toBeNull();
    await page.showChatContext(chat("a"));
    await page.showChatContext(chat("nobody"));
    expect(shown()).toBeNull();
    page.updateContextBar(reading(50));
    await page.showChatContext(null);
    expect(shown()).toBeNull();
  });

  it("asks nothing for a new chat, and not again for the one on screen", async () => {
    await page.showChatContext({ id: "new", messages: [] });
    expect(apiFetch).not.toHaveBeenCalled();
    answer("a", reading(40));
    const a = chat("a");
    await page.showChatContext(a);
    await page.showChatContext(a);
    expect(apiFetch).toHaveBeenCalledOnce();
  });

  it("gives way to what happened while it was on its way", async () => {
    let send!: (v: unknown) => void;
    const slow = (id: string) => answers.set(`/api/sessions/${id}/context`, () => new Promise((r) => { send = r; }));
    const during = async (c: ReturnType<typeof chat>, what: () => unknown) => {
      slow(c.id);
      const asked = page.showChatContext(c);
      await vi.waitFor(() => expect(send).toBeDefined());
      const late = send;
      await what();
      late(reading(40));
      await asked;
      send = undefined as never;
    };
    await during(chat("a"), () => page.updateContextBar(reading(55)));
    expect(shown()).toBe("55% context");
    const b = chat("b");
    await during(b, () => { b.compactedAt = 3; });
    expect(shown()).toBeNull();
    await during(chat("c"), () => page.showChatContext(null));
    expect(shown()).toBeNull();
  });

  it("is asked for wherever the chat on screen changes", () => {
    const actions = readFileSync(join(process.cwd(), "public", "js", "app-sidebar-actions.js"), "utf8");
    const count = (s: string) => actions.split(s).length - 1;
    expect(count("window.showChatContext(activeChat)")).toBe(count("laxSidePanelChat.onChatChanged()"));
  });
});
